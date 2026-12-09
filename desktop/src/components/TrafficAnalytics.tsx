import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  ArrowUpCircle,
  BarChart3,
  Calendar,
  Check,
  Cloud,
  Download,
  RefreshCw,
  Settings,
  TrendingUp,
} from 'lucide-react';
import {
  SysNetInterface,
  SysStats,
  SysTrafficReport,
  TrafficConfigUpdate,
} from '../lib/protocol';
import {
  billingModeLabel,
  computeBilledBytes,
  formatBytesShort,
  formatCycleRangeShort,
  formatDayShort,
  formatHourFull,
  meterTone,
} from '../lib/trafficFormat';
import { TrafficSettingsModal } from './TrafficSettingsModal';
import {
  fetchKiwiLiveInfo,
  formatKiwiResetDate,
  getActiveVpsBinding,
  getCachedKiwiLiveInfo,
  KiwiLiveInfo,
  VPS_PROVIDERS_CHANGED_EVENT,
} from '../lib/vpsProvider';

type RangeMode = '24h' | '30d' | 'cycle' | '12m';
type TableSort = 'time' | 'peak';

interface ChartDatum {
  key: string;
  tick: string;
  label: string;
  tx: number;
  rx: number;
  total: number;
  billed: number;
}

export interface TrafficAnalyticsProps {
  visible: boolean;
  connected: boolean;
  deviceId: string;
  deviceName: string;
  agentVersion?: string;
  netInterfaces?: SysNetInterface[];
  fetchTrafficReport: (
    year?: number,
    iface?: string
  ) => Promise<{ ok: boolean; report?: SysTrafficReport; error?: string; unsupported?: boolean }>;
  onUpdateTrafficConfig?: (
    cfg: TrafficConfigUpdate
  ) => Promise<{ ok: boolean; stats?: SysStats; error?: string }>;
  onOpenOverview: () => void;
  onRequestUpgrade?: () => void;
  onOpenVpsPanel?: () => void;
}

function niceChartPeak(rawMax: number): number {
  if (!Number.isFinite(rawMax) || rawMax <= 1024) return 1024;
  // Round up cleanly so Y-axis ticks look balanced
  return rawMax * 1.12;
}

export const TrafficAnalytics: React.FC<TrafficAnalyticsProps> = ({
  visible,
  connected,
  deviceId,
  deviceName,
  agentVersion,
  netInterfaces = [],
  fetchTrafficReport,
  onUpdateTrafficConfig,
  onOpenOverview,
  onRequestUpgrade,
  onOpenVpsPanel,
}) => {
  const [kiwiInfo, setKiwiInfo] = useState<KiwiLiveInfo | null>(() => {
    const b = getActiveVpsBinding(deviceId);
    return b ? getCachedKiwiLiveInfo(b.veid) : null;
  });
  const [hasKiwiBinding, setHasKiwiBinding] = useState<boolean>(() => Boolean(getActiveVpsBinding(deviceId)));
  const [report, setReport] = useState<SysTrafficReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [unsupported, setUnsupported] = useState(false);

  const [rangeMode, setRangeMode] = useState<RangeMode>('30d');
  const [selectedYear, setSelectedYear] = useState<number>(() => new Date().getFullYear());
  const [selectedNic, setSelectedNic] = useState<string>('');
  const [tableSort, setTableSort] = useState<TableSort>('time');
  const [hideZeroRows, setHideZeroRows] = useState(false);
  const [hoverKey, setHoverKey] = useState<string | null>(null);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
  const [exportedCsv, setExportedCsv] = useState(false);

  const reqSeqRef = useRef(0);
  const exportTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (exportTimerRef.current) window.clearTimeout(exportTimerRef.current);
    };
  }, []);

  const loadReport = useCallback(
    async (yearVal: number, nicVal: string, silent = false) => {
      const seq = ++reqSeqRef.current;
      if (!silent) setLoading(true);
      try {
        const res = await fetchTrafficReport(yearVal, nicVal);
        if (seq !== reqSeqRef.current) return;
        if (res.ok && res.report) {
          setReport(res.report);
          setUnsupported(false);
          setErrorMsg('');
        } else if (res.unsupported) {
          setUnsupported(true);
          setErrorMsg(res.error || '');
        } else if (res.error) {
          setErrorMsg(res.error);
        }
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [fetchTrafficReport]
  );

  // Fetch immediately on becoming visible or changing year/NIC, and auto-refresh every 10s while open
  useEffect(() => {
    if (!visible || !connected) return;
    void loadReport(selectedYear, selectedNic, Boolean(report));
    const timer = window.setInterval(() => {
      if (!unsupported) {
        void loadReport(selectedYear, selectedNic, true);
      }
    }, 10000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, connected, selectedYear, selectedNic, loadReport, unsupported]);

  useEffect(() => {
    let active = true;
    const syncKiwi = () => {
      const b = getActiveVpsBinding(deviceId);
      setHasKiwiBinding(Boolean(b));
      if (!b) {
        setKiwiInfo(null);
        return;
      }
      const cached = getCachedKiwiLiveInfo(b.veid);
      if (cached) setKiwiInfo(cached);
      if (!visible) return;
      void fetchKiwiLiveInfo(b, { force: false }).then((res) => {
        if (active && res.ok && res.info) setKiwiInfo(res.info);
      });
    };
    syncKiwi();
    window.addEventListener(VPS_PROVIDERS_CHANGED_EVENT, syncKiwi);
    return () => {
      active = false;
      window.removeEventListener(VPS_PROVIDERS_CHANGED_EVENT, syncKiwi);
    };
  }, [deviceId, visible]);

  const summary = report?.summary;
  const billingMode = summary?.config.billing_mode || 'both';

  const chartData = useMemo<ChartDatum[]>(() => {
    if (!report) return [];
    if (rangeMode === '24h') {
      return (report.hourly_24 || []).map((h) => ({
        key: h.hour,
        tick: h.label,
        label: formatHourFull(h.hour),
        tx: h.tx_bytes,
        rx: h.rx_bytes,
        total: h.tx_bytes + h.rx_bytes,
        billed: computeBilledBytes(h.rx_bytes, h.tx_bytes, billingMode),
      }));
    }
    if (rangeMode === '30d') {
      return (report.daily_30 || []).map((d) => ({
        key: d.date,
        tick: formatDayShort(d.date),
        label: d.date,
        tx: d.tx_bytes,
        rx: d.rx_bytes,
        total: d.tx_bytes + d.rx_bytes,
        billed: computeBilledBytes(d.rx_bytes, d.tx_bytes, billingMode),
      }));
    }
    if (rangeMode === 'cycle') {
      return (report.cycle_days || []).map((d) => ({
        key: d.date,
        tick: formatDayShort(d.date),
        label: d.date,
        tx: d.tx_bytes,
        rx: d.rx_bytes,
        total: d.tx_bytes + d.rx_bytes,
        billed: computeBilledBytes(d.rx_bytes, d.tx_bytes, billingMode),
      }));
    }
    return (report.monthly_12 || []).map((m) => ({
      key: m.month,
      tick: `${m.month_num}月`,
      label: `${m.month.slice(0, 4)} 年 ${String(m.month_num).padStart(2, '0')} 月`,
      tx: m.tx_bytes,
      rx: m.rx_bytes,
      total: m.tx_bytes + m.rx_bytes,
      billed: m.billed_bytes,
    }));
  }, [report, rangeMode, billingMode]);

  const chartMetrics = useMemo(() => {
    let maxBar = 0;
    let sumTx = 0;
    let sumRx = 0;
    let peakItem: ChartDatum | null = null;
    for (const d of chartData) {
      if (d.tx > maxBar) maxBar = d.tx;
      if (d.rx > maxBar) maxBar = d.rx;
      sumTx += d.tx;
      sumRx += d.rx;
      if (!peakItem || d.total > peakItem.total) {
        peakItem = d;
      }
    }
    const maxRowTotal = peakItem ? Math.max(peakItem.total, 1) : 1;
    return {
      yPeak: niceChartPeak(maxBar),
      sumTx,
      sumRx,
      sumTotal: sumTx + sumRx,
      peakItem,
      maxRowTotal,
    };
  }, [chartData]);

  const hoveredDatum = useMemo(() => {
    if (!hoverKey) return null;
    return chartData.find((d) => d.key === hoverKey) || null;
  }, [chartData, hoverKey]);

  const tableRows = useMemo(() => {
    const base = hideZeroRows ? chartData.filter((d) => d.total > 0) : [...chartData];
    if (tableSort === 'peak') {
      return [...base].sort((a, b) => {
        if (b.total !== a.total) return b.total - a.total;
        return b.key.localeCompare(a.key);
      });
    }
    // Reverse chronological so the latest hour/day/month is on top
    return [...base].reverse();
  }, [chartData, tableSort, hideZeroRows]);

  const nonZeroCount = useMemo(() => chartData.filter((d) => d.total > 0).length, [chartData]);

  const availableInterfaces = useMemo(() => {
    const list = [
      ...(report?.interfaces || []),
      ...netInterfaces.map((n) => n.name),
      ...(summary?.interface ? [summary.interface] : []),
    ];
    return Array.from(new Set(list)).filter(Boolean);
  }, [report, netInterfaces, summary]);

  const activeNicName = selectedNic || summary?.interface || availableInterfaces[0] || '';

  const bootNic = useMemo(() => {
    if (netInterfaces.length === 0) return null;
    if (activeNicName) {
      const matched = netInterfaces.find((n) => n.name === activeNicName);
      if (matched) return matched;
    }
    return netInterfaces[0];
  }, [netInterfaces, activeNicName]);

  const handleExportCsv = () => {
    if (!report || chartData.length === 0) return;
    const header = ['时间', '出站(Bytes)', '入站(Bytes)', '双向合计(Bytes)', '出站', '入站', '双向合计'];
    const lines = [header.join(',')];
    for (const row of chartData) {
      lines.push(
        [
          `"${row.label}"`,
          row.tx,
          row.rx,
          row.total,
          `"${formatBytesShort(row.tx)}"`,
          `"${formatBytesShort(row.rx)}"`,
          `"${formatBytesShort(row.total)}"`,
        ].join(',')
      );
    }
    const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const safeHost = (deviceName || 'vps').replace(/[^a-zA-Z0-9._-]+/g, '_');
    const suffix = rangeMode === '12m' ? `year-${report.selected_year}` : rangeMode;
    a.href = url;
    a.download = `${safeHost}-traffic-${suffix}-${activeNicName || 'nic'}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    setExportedCsv(true);
    if (exportTimerRef.current) window.clearTimeout(exportTimerRef.current);
    exportTimerRef.current = window.setTimeout(() => setExportedCsv(false), 1800);
  };

  if (unsupported) {
    return (
      <div className="srv-monitor-root">
        <div className="srv-upgrade-card">
          <div className="srv-upgrade-icon">
            <BarChart3 size={24} color="#60a5fa" />
          </div>
          <div className="srv-upgrade-title">升级被控端即可开启专业流量分析报表</div>
          <div className="srv-upgrade-desc">
            主机「{deviceName}」当前运行被控端 {agentVersion ? `v${agentVersion}` : '较旧版本'}，暂不支持按小时 / 30 天 / 账单周期 / 全年 12 个月多维流量报表。
            一键远程升级后即可查看完整趋势图表、周期用量预测与 CSV 明细导出。
          </div>
          <div className="srv-upgrade-actions">
            {onRequestUpgrade && (
              <button type="button" className="btn btn-primary" onClick={onRequestUpgrade}>
                <ArrowUpCircle size={14} />
                立即一键远程升级
              </button>
            )}
            <button type="button" className="btn" onClick={onOpenOverview}>
              <Activity size={14} />
              返回实时概览
            </button>
          </div>
        </div>
      </div>
    );
  }

  const todayTotal = summary ? summary.today.tx_bytes + summary.today.rx_bytes : 0;
  const dailyAvg = summary?.daily_avg_bytes ?? 0;
  const projected = summary?.projected_bytes ?? 0;
  const quotaBytes = summary?.config.quota_bytes || 0;
  const overProjected = quotaBytes > 0 && projected > quotaBytes;
  const prevBilled = summary
    ? computeBilledBytes(summary.prev_cycle.rx_bytes, summary.prev_cycle.tx_bytes, billingMode)
    : 0;

  const todayVsAvgPct =
    dailyAvg > 0 ? Math.round(((todayTotal - dailyAvg) / dailyAvg) * 100) : null;
  const projectedVsPrevPct =
    prevBilled > 0 && projected > 0
      ? Math.round(((projected - prevBilled) / prevBilled) * 100)
      : null;

  const tickStep =
    rangeMode === '12m'
      ? 1
      : rangeMode === '24h'
      ? 3
      : Math.max(1, Math.ceil(chartData.length / 7));

  return (
    <div className="srv-monitor-root">
      <div className="srv-monitor-inner trf-inner">
        {/* Top Header Card */}
        <section className="srv-spec-card trf-header-card">
          <div className="trf-header-row">
            <div className="srv-spec-title-wrap">
              <span className="srv-host-icon">
                <BarChart3 size={16} color="#60a5fa" />
              </span>
              <div style={{ minWidth: 0 }}>
                <div className="srv-spec-headline">
                  <span className="srv-hostname">{deviceName} · 流量分析报表</span>
                  {summary && (
                    <span
                      className="badge badge-blue srv-num"
                      title={`账单重置日：每月 ${summary.config.reset_day || 1} 号 · 下次重置：${summary.cycle_end}`}
                    >
                      <Calendar size={11} />
                      {formatCycleRangeShort(summary.cycle_start, summary.cycle_end)} · 剩 {summary.days_left} 天
                    </span>
                  )}
                  {summary && (
                    <span className="badge badge-muted">{billingModeLabel(billingMode)}</span>
                  )}
                </div>
              </div>
            </div>

            <div className="trf-header-actions">
              {availableInterfaces.length > 0 && (
                <select
                  className="select-sm trf-nic-select"
                  value={activeNicName}
                  onChange={(e) => {
                    setSelectedNic(e.target.value);
                    setHoverKey(null);
                  }}
                  title="切换查看的网卡流量账本"
                >
                  {availableInterfaces.map((nic) => (
                    <option key={nic} value={nic}>
                      {nic}
                    </option>
                  ))}
                </select>
              )}

              <button
                type="button"
                className="btn btn-sm trf-refresh-btn"
                disabled={loading || !connected}
                onClick={() => void loadReport(selectedYear, selectedNic, false)}
                title="立即刷新流量报表"
              >
                <RefreshCw size={12} className={loading ? 'spin' : ''} />
                <span>刷新</span>
              </button>

              <button
                type="button"
                className={`btn btn-sm trf-csv-btn ${exportedCsv ? 'copied' : ''}`}
                disabled={!report || chartData.length === 0}
                onClick={handleExportCsv}
                title="将当前视图的分时段流量明细导出为 CSV 文件"
              >
                {exportedCsv ? <Check size={12} color="#34d399" /> : <Download size={12} />}
                <span>{exportedCsv ? '已导出' : '导出 CSV'}</span>
              </button>

              {hasKiwiBinding && onOpenVpsPanel && (
                <button
                  type="button"
                  className="btn btn-sm srv-kiwi-panel-btn"
                  onClick={onOpenVpsPanel}
                  title="打开搬瓦工 KiwiVM 面板（电源 / 快照 / 换机房）"
                >
                  <Cloud size={12} />
                  <span>VPS 面板</span>
                </button>
              )}

              {onUpdateTrafficConfig && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary trf-cfg-btn"
                  disabled={!summary}
                  onClick={() => setShowSettingsModal(true)}
                  title="配置账单重置日、月限额、搬瓦工 KiwiVM API 与初始校准"
                >
                  <Settings size={12} />
                  <span>账单设置</span>
                </button>
              )}
            </div>
          </div>
        </section>

        {errorMsg && !report && (
          <div className="modal-feedback err" style={{ marginTop: 0 }}>
            获取流量分析报表失败：{errorMsg}
          </div>
        )}

        {/* 4 Fixed-Grid KPI Summary Cards */}
        <div className="trf-kpi-grid srv-num">
          {/* KPI 1: Today */}
          <div className="trf-kpi-card">
            <div className="trf-kpi-top">
              <span className="trf-kpi-label">今日流量</span>
              <span
                className={`trf-kpi-pill ${
                  todayVsAvgPct !== null && todayVsAvgPct > 35
                    ? 'warn'
                    : todayVsAvgPct !== null && todayVsAvgPct < -10
                    ? 'good'
                    : 'muted'
                }`}
                title="今日双向总流量与本周期日均流量对比"
              >
                {todayVsAvgPct !== null
                  ? `较日均 ${todayVsAvgPct >= 0 ? '+' : ''}${todayVsAvgPct}%`
                  : '实时累计'}
              </span>
            </div>
            <div className="trf-kpi-val">
              {summary ? formatBytesShort(todayTotal) : '--'}
            </div>
            <div className="trf-kpi-sub">
              <span className="tx">↑ {summary ? formatBytesShort(summary.today.tx_bytes) : '--'}</span>
              <span className="sep">·</span>
              <span className="rx">↓ {summary ? formatBytesShort(summary.today.rx_bytes) : '--'}</span>
            </div>
          </div>

          {/* KPI 2: Current Billing Cycle + Forecast (prefers BandwagonHost KiwiVM official billing when bound!) */}
          <div className="trf-kpi-card accent">
            <div className="trf-kpi-top">
              <span className="trf-kpi-label">
                {kiwiInfo ? '本账单周期 · 官方' : '本账单周期'}
              </span>
              <span className={`trf-kpi-pill ${overProjected ? 'crit' : 'blue'}`}>
                {kiwiInfo
                  ? `KiwiVM ${kiwiInfo.monthlyMultiplier}x`
                  : overProjected
                  ? '预计超额'
                  : billingModeLabel(billingMode)}
              </span>
            </div>
            <div className="trf-kpi-val">
              {kiwiInfo
                ? formatBytesShort(kiwiInfo.usedBytes)
                : summary
                ? formatBytesShort(summary.billed_bytes)
                : '--'}
            </div>
            {kiwiInfo && kiwiInfo.quotaBytes > 0 ? (
              <div className="trf-kpi-quota">
                <div className="srv-meter-track" style={{ height: 5 }}>
                  <div
                    className={`srv-meter-fill ${meterTone(kiwiInfo.usedPct)}`}
                    style={{ width: `${Math.min(100, Math.max(0, kiwiInfo.usedPct))}%` }}
                  />
                </div>
                <span className={`trf-kpi-quota-pct ${meterTone(kiwiInfo.usedPct)}`}>
                  {kiwiInfo.usedPct.toFixed(1)}%
                </span>
              </div>
            ) : summary && quotaBytes > 0 ? (
              <div className="trf-kpi-quota">
                <div className="srv-meter-track" style={{ height: 5 }}>
                  <div
                    className={`srv-meter-fill ${meterTone(summary.used_pct)}`}
                    style={{ width: `${Math.min(100, Math.max(0, summary.used_pct))}%` }}
                  />
                </div>
                <span className={`trf-kpi-quota-pct ${meterTone(summary.used_pct)}`}>
                  {summary.used_pct.toFixed(1)}%
                </span>
              </div>
            ) : null}
            <div className="trf-kpi-sub">
              {kiwiInfo ? (() => {
                const rst = formatKiwiResetDate(kiwiInfo.nextResetTs);
                return (
                  <>
                    <span>限额 {formatBytesShort(kiwiInfo.quotaBytes)}</span>
                    <span className="sep">·</span>
                    <span>剩 {rst.daysLeft} 天重置</span>
                  </>
                );
              })() : (
                <>
                  <span>日均 {summary ? formatBytesShort(dailyAvg) : '--'}</span>
                  <span className="sep">·</span>
                  <span className={overProjected ? 'warn-txt' : ''}>
                    预计 {summary ? formatBytesShort(projected) : '--'}
                  </span>
                </>
              )}
            </div>
          </div>

          {/* KPI 3: Previous Billing Cycle */}
          <div className="trf-kpi-card">
            <div className="trf-kpi-top">
              <span className="trf-kpi-label">上个账单周期</span>
              <span
                className={`trf-kpi-pill ${
                  projectedVsPrevPct !== null
                    ? projectedVsPrevPct > 15
                      ? 'warn'
                      : projectedVsPrevPct < -10
                      ? 'good'
                      : 'muted'
                    : 'muted'
                }`}
                title="本周期按日均推算的预计用量与上个完整账单周期的环比变化"
              >
                {projectedVsPrevPct !== null
                  ? `预计环比 ${projectedVsPrevPct >= 0 ? '+' : ''}${projectedVsPrevPct}%`
                  : prevBilled > 0
                  ? '历史对照'
                  : '暂无上期'}
              </span>
            </div>
            <div className="trf-kpi-val">
              {summary ? formatBytesShort(prevBilled) : '--'}
            </div>
            <div className="trf-kpi-sub">
              <span className="tx">
                ↑ {summary ? formatBytesShort(summary.prev_cycle.tx_bytes) : '--'}
              </span>
              <span className="sep">·</span>
              <span className="rx">
                ↓ {summary ? formatBytesShort(summary.prev_cycle.rx_bytes) : '--'}
              </span>
            </div>
          </div>

          {/* KPI 4: Selected Year Total */}
          <div className="trf-kpi-card">
            <div className="trf-kpi-top">
              <span className="trf-kpi-label">
                {report?.selected_year || selectedYear} 年度累计
              </span>
              <span className="trf-kpi-pill muted">
                月均 {report ? formatBytesShort(report.month_avg_bytes) : '--'}
              </span>
            </div>
            <div className="trf-kpi-val">
              {report ? formatBytesShort(report.year_billed) : '--'}
            </div>
            <div className="trf-kpi-sub">
              <span className="tx">↑ {report ? formatBytesShort(report.year_tx_bytes) : '--'}</span>
              <span className="sep">·</span>
              <span className="rx">↓ {report ? formatBytesShort(report.year_rx_bytes) : '--'}</span>
            </div>
          </div>
        </div>

        {/* Interactive Multi-Granularity Bar Chart Card */}
        <section className="srv-card trf-chart-card">
          <div className="trf-chart-toolbar">
            <div className="trf-range-seg">
              {(
                [
                  { id: '24h', label: '24 小时' },
                  { id: '30d', label: '近 30 天' },
                  { id: 'cycle', label: '本账单周期' },
                  { id: '12m', label: '全年 12 个月' },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`trf-range-btn ${rangeMode === item.id ? 'active' : ''}`}
                  onClick={() => {
                    setRangeMode(item.id);
                    setHoverKey(null);
                  }}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="trf-chart-controls-right">
              {rangeMode === '12m' && (
                <select
                  className="select-sm trf-year-select srv-num"
                  value={report?.selected_year || selectedYear}
                  onChange={(e) => {
                    setSelectedYear(Number(e.target.value));
                    setHoverKey(null);
                  }}
                  title="切换查看年份"
                >
                  {(report?.available_years && report.available_years.length > 0
                    ? report.available_years
                    : [selectedYear]
                  ).map((yr) => (
                    <option key={yr} value={yr}>
                      {yr} 年
                    </option>
                  ))}
                </select>
              )}
              <div className="trf-legend">
                <span className="trf-legend-item tx">
                  <i className="dot tx" />
                  出站 ↑
                </span>
                <span className="trf-legend-item rx">
                  <i className="dot rx" />
                  入站 ↓
                </span>
              </div>
            </div>
          </div>

          {/* Fixed-Height Zero-Jitter Inspection Strip */}
          <div className="trf-inspect-bar srv-num">
            {hoveredDatum ? (
              <>
                <span className="trf-inspect-title active">{hoveredDatum.label}</span>
                <div className="trf-inspect-metrics">
                  <span className="tx">
                    <ArrowUp size={11} />
                    出站 {formatBytesShort(hoveredDatum.tx)}
                  </span>
                  <span className="rx">
                    <ArrowDown size={11} />
                    入站 {formatBytesShort(hoveredDatum.rx)}
                  </span>
                  <span className="total">合计 {formatBytesShort(hoveredDatum.total)}</span>
                  <span className="share">
                    占比{' '}
                    {chartMetrics.sumTotal > 0
                      ? `${((hoveredDatum.total / chartMetrics.sumTotal) * 100).toFixed(1)}%`
                      : '0.0%'}
                  </span>
                </div>
              </>
            ) : (
              <>
                <span className="trf-inspect-title">
                  <TrendingUp size={12} />
                  当前视图汇总（{chartData.length} 个时段）
                </span>
                <div className="trf-inspect-metrics">
                  <span className="tx">↑ {formatBytesShort(chartMetrics.sumTx)}</span>
                  <span className="rx">↓ {formatBytesShort(chartMetrics.sumRx)}</span>
                  <span className="total">合计 {formatBytesShort(chartMetrics.sumTotal)}</span>
                  {chartMetrics.peakItem && chartMetrics.peakItem.total > 0 && (
                    <span className="share">
                      峰值 {chartMetrics.peakItem.tick} ({formatBytesShort(chartMetrics.peakItem.total)})
                    </span>
                  )}
                </div>
              </>
            )}
          </div>

          {/* Main Paired-Bar SVG Chart */}
          <div className="trf-chart-stage" onMouseLeave={() => setHoverKey(null)}>
            <div className="trf-yaxis srv-num">
              <span>{formatBytesShort(chartMetrics.yPeak)}</span>
              <span>{formatBytesShort(chartMetrics.yPeak * 0.75)}</span>
              <span>{formatBytesShort(chartMetrics.yPeak * 0.5)}</span>
              <span>{formatBytesShort(chartMetrics.yPeak * 0.25)}</span>
              <span>0</span>
            </div>

            <div className="trf-plot-col">
              <div className="trf-svg-box">
                <svg
                  className="trf-svg"
                  viewBox="0 0 720 184"
                  preserveAspectRatio="none"
                  role="img"
                  aria-label="VPS 分时段流量柱状图"
                >
                  {[0, 46, 92, 138, 183].map((y) => (
                    <line key={y} x1="0" y1={y} x2="720" y2={y} className="trf-grid-line" />
                  ))}
                  {chartData.map((d, i) => {
                    const count = Math.max(chartData.length, 1);
                    const slotW = 720 / count;
                    const x0 = i * slotW;
                    const pad = Math.min(slotW * 0.16, 8);
                    const innerW = Math.max(4, slotW - pad * 2);
                    const gap = Math.min(2.4, innerW * 0.12);
                    const barW = Math.max(1.8, (innerW - gap) / 2);

                    const txH =
                      d.tx > 0 ? Math.max(2.5, (d.tx / chartMetrics.yPeak) * 176) : 0;
                    const rxH =
                      d.rx > 0 ? Math.max(2.5, (d.rx / chartMetrics.yPeak) * 176) : 0;
                    const isHover = hoverKey === d.key;

                    return (
                      <g
                        key={d.key}
                        onMouseEnter={() => setHoverKey(d.key)}
                        style={{ cursor: 'pointer' }}
                      >
                        <rect
                          x={x0}
                          y={0}
                          width={slotW}
                          height={184}
                          className={`trf-hit-zone ${isHover ? 'active' : ''}`}
                        />
                        {txH > 0 && (
                          <rect
                            x={x0 + pad}
                            y={183 - txH}
                            width={barW}
                            height={txH}
                            rx="1.5"
                            className={`trf-bar-tx ${isHover ? 'active' : ''}`}
                          />
                        )}
                        {rxH > 0 && (
                          <rect
                            x={x0 + pad + barW + gap}
                            y={183 - rxH}
                            width={barW}
                            height={rxH}
                            rx="1.5"
                            className={`trf-bar-rx ${isHover ? 'active' : ''}`}
                          />
                        )}
                      </g>
                    );
                  })}
                </svg>
              </div>

              {/* Crisp HTML X-axis ticks aligned 1:1 with SVG slots */}
              <div
                className="trf-xaxis srv-num"
                style={{ gridTemplateColumns: `repeat(${Math.max(chartData.length, 1)}, minmax(0, 1fr))` }}
              >
                {chartData.map((d, i) => {
                  const showTick = i % tickStep === 0 || i === chartData.length - 1;
                  const isHover = hoverKey === d.key;
                  return (
                    <span
                      key={d.key}
                      className={`trf-xtick ${showTick || isHover ? 'show' : ''} ${isHover ? 'active' : ''}`}
                    >
                      {showTick || isHover ? d.tick : ''}
                    </span>
                  );
                })}
              </div>
            </div>
          </div>
        </section>

        {/* Detailed Breakdown Table Card */}
        <section className="srv-card trf-table-card">
          <div className="srv-card-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span className="srv-card-title">分时段流量明细</span>
              <span className="srv-card-sub srv-num">
                共 {chartData.length} 个时段 · 活跃 {nonZeroCount} 条
              </span>
            </div>

            <div className="trf-table-controls">
              <button
                type="button"
                className={`btn btn-sm trf-filter-btn ${hideZeroRows ? 'active' : ''}`}
                onClick={() => setHideZeroRows((v) => !v)}
                title="隐藏流量为 0 的空闲时段"
              >
                {hideZeroRows ? '仅看有流量' : '显示全部'}
              </button>
              <div className="srv-sort-seg">
                <button
                  type="button"
                  className={`srv-sort-btn trf-sort-btn ${tableSort === 'time' ? 'active' : ''}`}
                  onClick={() => setTableSort('time')}
                >
                  按时间倒序
                </button>
                <button
                  type="button"
                  className={`srv-sort-btn trf-sort-btn ${tableSort === 'peak' ? 'active' : ''}`}
                  onClick={() => setTableSort('peak')}
                >
                  按流量最高
                </button>
              </div>
            </div>
          </div>

          <div className="srv-table-wrap trf-table-wrap">
            <table className="srv-table trf-table">
              <thead>
                <tr>
                  <th style={{ width: 162 }}>时间</th>
                  <th style={{ width: 122, textAlign: 'right' }}>出站 ↑</th>
                  <th style={{ width: 122, textAlign: 'right' }}>入站 ↓</th>
                  <th style={{ width: 126, textAlign: 'right' }}>双向合计</th>
                  <th>占比分布</th>
                </tr>
              </thead>
              <tbody>
                {tableRows.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="srv-table-empty">
                      {loading
                        ? '正在加载历史流量账本...'
                        : hideZeroRows
                        ? '当前时间范围内暂无非零流量记录'
                        : '暂无历史流量数据，系统正在持续每 30 秒采样写入账本'}
                    </td>
                  </tr>
                ) : (
                  tableRows.map((row) => {
                    const barWidthPct =
                      row.total > 0 ? Math.max(2, (row.total / chartMetrics.maxRowTotal) * 100) : 0;
                    const txShareInRow = row.total > 0 ? (row.tx / row.total) * 100 : 0;
                    const rxShareInRow = row.total > 0 ? (row.rx / row.total) * 100 : 0;
                    const periodSharePct =
                      chartMetrics.sumTotal > 0 ? (row.total / chartMetrics.sumTotal) * 100 : 0;
                    const isHover = hoverKey === row.key;
                    return (
                      <tr
                        key={row.key}
                        className={isHover ? 'trf-row-active' : ''}
                        onMouseEnter={() => setHoverKey(row.key)}
                        onMouseLeave={() => setHoverKey(null)}
                      >
                        <td className="trf-col-time srv-num">{row.label}</td>
                        <td className="trf-col-tx srv-num">{formatBytesShort(row.tx)}</td>
                        <td className="trf-col-rx srv-num">{formatBytesShort(row.rx)}</td>
                        <td className="trf-col-total srv-num">{formatBytesShort(row.total)}</td>
                        <td>
                          <div className="trf-share-cell">
                            <div className="trf-share-track">
                              <div className="trf-share-fill" style={{ width: `${barWidthPct}%` }}>
                                {txShareInRow > 0 && (
                                  <span
                                    className="trf-share-seg tx"
                                    style={{ width: `${txShareInRow}%` }}
                                  />
                                )}
                                {rxShareInRow > 0 && (
                                  <span
                                    className="trf-share-seg rx"
                                    style={{ width: `${rxShareInRow}%` }}
                                  />
                                )}
                              </div>
                            </div>
                            <span className="trf-share-pct srv-num">
                              {periodSharePct.toFixed(1)}%
                            </span>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {onUpdateTrafficConfig && (
        <TrafficSettingsModal
          open={showSettingsModal}
          deviceId={deviceId}
          hostLabel={deviceName}
          traffic={summary}
          interfaces={availableInterfaces}
          bootNic={bootNic}
          onClose={() => setShowSettingsModal(false)}
          onSave={onUpdateTrafficConfig}
          onSaved={() => {
            void loadReport(selectedYear, selectedNic, false);
          }}
          onOpenVpsPanel={onOpenVpsPanel}
        />
      )}
    </div>
  );
};
