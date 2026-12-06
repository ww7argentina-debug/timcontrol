import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  ArrowUpCircle,
  Calendar,
  Check,
  Copy,
  Cpu,
  HardDrive,
  MemoryStick,
  Network,
  RefreshCw,
  Server,
  Settings,
  Terminal as TerminalIcon,
  X,
} from 'lucide-react';
import { SysStats, TrafficBillingMode, TrafficConfigUpdate } from '../lib/protocol';
import { TransportKind } from '../lib/connection';

interface ServerMonitorProps {
  visible: boolean;
  connected: boolean;
  deviceName: string;
  agentVersion?: string;
  transport?: TransportKind;
  activeRelayName?: string;
  latency: number | null;
  latencyHistory: number[];
  fetchSysStats: () => Promise<{ ok: boolean; stats?: SysStats; error?: string; unsupported?: boolean }>;
  onUpdateTrafficConfig?: (
    cfg: TrafficConfigUpdate
  ) => Promise<{ ok: boolean; stats?: SysStats; error?: string }>;
  onOpenTerminal: () => void;
  onRequestUpgrade?: () => void;
}

interface NetPoint {
  tx: number; // bytes/s
  rx: number; // bytes/s
}

const MAX_HISTORY = 45;

function formatBytesShort(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes < 100 * 1024 * 1024 ? 1 : 0)} MB`;
  if (bytes < 1024 * 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024 * 1024 * 1024)).toFixed(2)} TB`;
}

const GIB = 1024 * 1024 * 1024;
const TIB = 1024 * GIB;

function formatCycleRangeShort(startISO: string, endISO: string): string {
  // endISO is exclusive next-reset date; display inclusive last day (end - 1 day)
  const partsS = startISO.split('-');
  const partsE = endISO.split('-');
  if (partsS.length !== 3 || partsE.length !== 3) return `${startISO} ~ ${endISO}`;
  const endDate = new Date(Number(partsE[0]), Number(partsE[1]) - 1, Number(partsE[2]));
  endDate.setDate(endDate.getDate() - 1);
  const em = String(endDate.getMonth() + 1).padStart(2, '0');
  const ed = String(endDate.getDate()).padStart(2, '0');
  return `${partsS[1]}/${partsS[2]} – ${em}/${ed}`;
}

function billingModeLabel(mode?: TrafficBillingMode): string {
  switch (mode) {
    case 'tx':
      return '仅计出站 ↑';
    case 'rx':
      return '仅计入站 ↓';
    case 'max':
      return '单向较大值';
    default:
      return '双向合计';
  }
}

function formatRateShort(bps: number): string {
  if (!Number.isFinite(bps) || bps <= 0) return '0 B/s';
  if (bps < 1024) return `${Math.round(bps)} B/s`;
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(bps < 10 * 1024 ? 1 : 0)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
}

function formatUptime(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '--';
  const days = Math.floor(sec / 86400);
  const hrs = Math.floor((sec % 86400) / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  if (days > 0) return `${days} 天 ${hrs} 小时`;
  if (hrs > 0) return `${hrs} 小时 ${mins} 分`;
  return `${Math.max(1, mins)} 分钟`;
}

function meterTone(pct: number): 'ok' | 'warn' | 'crit' {
  if (pct >= 85) return 'crit';
  if (pct >= 60) return 'warn';
  return 'ok';
}

export const ServerMonitor: React.FC<ServerMonitorProps> = ({
  visible,
  connected,
  deviceName,
  agentVersion,
  transport,
  activeRelayName,
  latency,
  latencyHistory,
  fetchSysStats,
  onUpdateTrafficConfig,
  onOpenTerminal,
  onRequestUpgrade,
}) => {
  const [stats, setStats] = useState<SysStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [unsupported, setUnsupported] = useState(false);
  const [selectedNic, setSelectedNic] = useState<string>('');
  const [procSort, setProcSort] = useState<'cpu' | 'mem'>('cpu');
  const [copiedIP, setCopiedIP] = useState(false);
  const [netHistoryByNic, setNetHistoryByNic] = useState<Record<string, NetPoint[]>>({});
  const [showTrafficModal, setShowTrafficModal] = useState(false);
  const [cfgResetDay, setCfgResetDay] = useState(1);
  const [cfgQuotaVal, setCfgQuotaVal] = useState('');
  const [cfgQuotaUnit, setCfgQuotaUnit] = useState<'GB' | 'TB'>('GB');
  const [cfgBillingMode, setCfgBillingMode] = useState<TrafficBillingMode>('both');
  const [cfgInterface, setCfgInterface] = useState('');
  const [cfgCalibrate, setCfgCalibrate] = useState(false);
  const [cfgCalibTxGB, setCfgCalibTxGB] = useState('');
  const [cfgCalibRxGB, setCfgCalibRxGB] = useState('');
  const [savingTraffic, setSavingTraffic] = useState(false);
  const [trafficSaveErr, setTrafficSaveErr] = useState('');
  const inFlightRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Poll live telemetry every 2s ONLY when this monitor view is visible and connected
  useEffect(() => {
    if (!visible || !connected) return;
    let cancelled = false;

    const pollOnce = async () => {
      if (inFlightRef.current || cancelled) return;
      inFlightRef.current = true;
      setLoading((prev) => (stats ? prev : true));
      try {
        const res = await fetchSysStats();
        if (cancelled) return;
        if (res.ok && res.stats) {
          const s = res.stats;
          setStats(s);
          setUnsupported(false);
          setErrorMsg('');
          if (s.net_interfaces && s.net_interfaces.length > 0) {
            setSelectedNic((cur) => {
              if (cur && s.net_interfaces!.some((n) => n.name === cur)) return cur;
              return s.net_interfaces![0].name;
            });
            setNetHistoryByNic((prev) => {
              const next: Record<string, NetPoint[]> = { ...prev };
              for (const iface of s.net_interfaces!) {
                const arr = [...(next[iface.name] || []), { tx: iface.tx_bytes_rate || 0, rx: iface.rx_bytes_rate || 0 }];
                next[iface.name] = arr.length > MAX_HISTORY ? arr.slice(-MAX_HISTORY) : arr;
              }
              return next;
            });
          }
        } else if (res.unsupported) {
          setUnsupported(true);
          setErrorMsg(res.error || '');
        } else if (res.error) {
          setErrorMsg(res.error);
        }
      } finally {
        inFlightRef.current = false;
        if (!cancelled) setLoading(false);
      }
    };

    void pollOnce();
    const timer = window.setInterval(() => {
      if (!unsupported) void pollOnce();
    }, 2000);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [visible, connected, fetchSysStats, unsupported]);

  const activeNic = useMemo(() => {
    const list = stats?.net_interfaces || [];
    if (list.length === 0) return null;
    return list.find((n) => n.name === selectedNic) || list[0];
  }, [stats, selectedNic]);

  const activeNetSeries = useMemo(() => {
    if (!activeNic) return [];
    return netHistoryByNic[activeNic.name] || [];
  }, [activeNic, netHistoryByNic]);

  const netPeak = useMemo(() => {
    let peak = 1024; // minimum 1 KB/s scale
    for (const p of activeNetSeries) {
      if (p.tx > peak) peak = p.tx;
      if (p.rx > peak) peak = p.rx;
    }
    return peak;
  }, [activeNetSeries]);

  const latencyStats = useMemo(() => {
    if (latencyHistory.length === 0) {
      return { min: latency ?? 0, avg: latency ?? 0, max: Math.max(latency ?? 0, 50) };
    }
    let min = latencyHistory[0];
    let max = latencyHistory[0];
    let sum = 0;
    for (const v of latencyHistory) {
      if (v < min) min = v;
      if (v > max) max = v;
      sum += v;
    }
    return {
      min,
      avg: Math.round(sum / latencyHistory.length),
      max: Math.max(max, 20),
    };
  }, [latencyHistory, latency]);

  const sortedProcesses = useMemo(() => {
    const list = [...(stats?.processes || [])];
    list.sort((a, b) => {
      if (procSort === 'mem') {
        if (b.mem_bytes !== a.mem_bytes) return b.mem_bytes - a.mem_bytes;
        return b.cpu_pct - a.cpu_pct;
      }
      if (b.cpu_pct !== a.cpu_pct) return b.cpu_pct - a.cpu_pct;
      return b.mem_bytes - a.mem_bytes;
    });
    return list.slice(0, 10);
  }, [stats, procSort]);

  const displayIP = stats?.public_ip || stats?.primary_ips?.[0] || activeNic?.ips?.[0] || '';
  const traffic = stats?.traffic;

  const openTrafficSettings = () => {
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
    setTrafficSaveErr('');
    setShowTrafficModal(true);
  };

  const handleSaveTrafficConfig = async () => {
    if (!onUpdateTrafficConfig || savingTraffic) return;
    const rawQuota = cfgQuotaVal.trim();
    let quotaBytes = 0;
    if (rawQuota) {
      const parsed = Number(rawQuota);
      if (!Number.isFinite(parsed) || parsed < 0) {
        setTrafficSaveErr('月流量上限请输入有效的非负数字（留空为不限额）');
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
        setTrafficSaveErr('校准流量请输入有效的非负数字 (GB)');
        return;
      }
      calibTxBytes = Math.round(txN * GIB);
      calibRxBytes = Math.round(rxN * GIB);
    }

    setSavingTraffic(true);
    setTrafficSaveErr('');
    try {
      const res = await onUpdateTrafficConfig({
        reset_day: cfgResetDay,
        quota_bytes: quotaBytes,
        billing_mode: cfgBillingMode,
        interface: cfgInterface,
        calibrate: cfgCalibrate,
        calib_tx_bytes: calibTxBytes,
        calib_rx_bytes: calibRxBytes,
      });
      if (res.ok) {
        if (res.stats) setStats(res.stats);
        setShowTrafficModal(false);
      } else {
        setTrafficSaveErr(res.error || '保存失败，请确认远端被控端已升级到最新版');
      }
    } finally {
      setSavingTraffic(false);
    }
  };

  const handleCopyIP = async () => {
    if (!displayIP) return;
    try {
      if (window.timcontrol?.writeClipboard) {
        await window.timcontrol.writeClipboard(displayIP);
      } else {
        await navigator.clipboard.writeText(displayIP);
      }
      setCopiedIP(true);
      if (copyTimerRef.current) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedIP(false), 1800);
    } catch {
      // ignore
    }
  };

  const routeLabel =
    transport === 'LAN'
      ? '局域网直连'
      : transport === 'IPv6'
      ? 'IPv6 直连'
      : transport === 'P2P'
      ? 'P2P 直连'
      : activeRelayName
      ? `中转 ${activeRelayName}`
      : '中转 VPS';

  if (unsupported) {
    return (
      <div className="srv-monitor-root">
        <div className="srv-upgrade-card">
          <div className="srv-upgrade-icon">
            <Activity size={24} color="#60a5fa" />
          </div>
          <div className="srv-upgrade-title">升级被控端即可开启实时服务器监控</div>
          <div className="srv-upgrade-desc">
            主机「{deviceName}」当前运行被控端 {agentVersion ? `v${agentVersion}` : '较旧版本'}，暂不支持实时采集硬件与系统监控。
            一键远程升级到最新版后，即可实时查看 CPU 型号、操作系统、内存/交换、流量波形、延迟与 Top 进程。
          </div>
          <div className="srv-upgrade-actions">
            {onRequestUpgrade && (
              <button type="button" className="btn btn-primary" onClick={onRequestUpgrade}>
                <ArrowUpCircle size={14} />
                立即一键远程升级
              </button>
            )}
            <button type="button" className="btn" onClick={onOpenTerminal}>
              <TerminalIcon size={14} />
              先进入 Root 终端
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="srv-monitor-root">
      <div className="srv-monitor-inner">
        {/* Top System Hardware & OS Spec Card */}
        <section className="srv-spec-card">
          <div className="srv-spec-top">
            <div className="srv-spec-title-wrap">
              <span className="srv-host-icon">
                <Server size={16} color="#60a5fa" />
              </span>
              <div style={{ minWidth: 0 }}>
                <div className="srv-spec-headline">
                  <span className="srv-hostname">{stats?.hostname || deviceName}</span>
                  {stats?.os_pretty && <span className="badge badge-blue">{stats.os_pretty}</span>}
                  {stats?.kernel && (
                    <span className="badge badge-muted srv-mono-badge" title={`Linux 内核 ${stats.kernel}`}>
                      Kernel {stats.kernel}
                    </span>
                  )}
                  {stats?.arch && <span className="badge badge-muted">{stats.arch}</span>}
                </div>
              </div>
            </div>

            <div className="srv-spec-actions">
              {displayIP && (
                <button
                  type="button"
                  className={`btn btn-sm srv-ip-btn ${copiedIP ? 'copied' : ''}`}
                  onClick={() => void handleCopyIP()}
                  title="点击复制服务器 IP 地址"
                >
                  <span className="srv-ip-text">{displayIP}</span>
                  {copiedIP ? <Check size={12} color="#34d399" /> : <Copy size={12} />}
                </button>
              )}
              <button type="button" className="btn btn-sm btn-primary" onClick={onOpenTerminal}>
                <TerminalIcon size={12} />
                打开终端
              </button>
            </div>
          </div>

          <div className="srv-spec-grid">
            <div className="srv-spec-cell">
              <span className="srv-spec-label">
                <Cpu size={12} />
                CPU 型号
              </span>
              <span className="srv-spec-val" title={stats?.cpu_model || ''}>
                {stats ? `${stats.cpu_model || '--'} · ${stats.cpu_cores || 1} vCPU` : '读取中...'}
              </span>
            </div>
            <div className="srv-spec-cell">
              <span className="srv-spec-label">
                <MemoryStick size={12} />
                内存 / 交换规格
              </span>
              <span className="srv-spec-val srv-num">
                {stats
                  ? `${formatBytesShort(stats.mem_total)}${
                      stats.swap_total > 0 ? ` · Swap ${formatBytesShort(stats.swap_total)}` : ' · 未启 Swap'
                    }`
                  : '读取中...'}
              </span>
            </div>
            <div className="srv-spec-cell">
              <span className="srv-spec-label">
                <Activity size={12} />
                持续运行
              </span>
              <span className="srv-spec-val srv-num">
                {stats ? formatUptime(stats.uptime_sec) : '--'}
              </span>
            </div>
            <div className="srv-spec-cell">
              <span className="srv-spec-label">
                <RefreshCw size={11} className={loading ? 'spin' : ''} />
                平均负载 (1 / 5 / 15m)
              </span>
              <span className="srv-spec-val srv-num">
                {stats
                  ? `${stats.load1.toFixed(2)}  ·  ${stats.load5.toFixed(2)}  ·  ${stats.load15.toFixed(2)}`
                  : '--'}
              </span>
            </div>
          </div>
        </section>

        {errorMsg && !stats && (
          <div className="modal-feedback err" style={{ marginTop: 0 }}>
            获取系统监控失败：{errorMsg}
          </div>
        )}

        {/* Main 2-Column Telemetry Grid */}
        <div className="srv-grid">
          {/* Left Column: Meters + Network Chart + Latency Chart */}
          <div className="srv-col">
            {/* CPU / Memory / Swap Live Bars */}
            <section className="srv-card">
              <div className="srv-card-head">
                <span className="srv-card-title">实时资源占用</span>
                <span className="srv-card-sub">每 2 秒刷新</span>
              </div>
              <div className="srv-meters">
                <div className="srv-meter-row">
                  <span className="srv-meter-label">CPU</span>
                  <div className="srv-meter-track">
                    <div
                      className={`srv-meter-fill ${meterTone(stats?.cpu_pct || 0)}`}
                      style={{ width: `${Math.min(100, Math.max(0, stats?.cpu_pct || 0))}%` }}
                    />
                  </div>
                  <span className="srv-meter-val srv-num">
                    {stats ? `${stats.cpu_pct.toFixed(1)}%` : '--%'}
                  </span>
                </div>

                <div className="srv-meter-row">
                  <span className="srv-meter-label">内存</span>
                  <div className="srv-meter-track">
                    <div
                      className={`srv-meter-fill ${meterTone(stats?.mem_pct || 0)}`}
                      style={{ width: `${Math.min(100, Math.max(0, stats?.mem_pct || 0))}%` }}
                    />
                  </div>
                  <span className="srv-meter-val srv-num">
                    {stats
                      ? `${stats.mem_pct.toFixed(1)}% · ${formatBytesShort(stats.mem_used)}/${formatBytesShort(stats.mem_total)}`
                      : '--'}
                  </span>
                </div>

                <div className="srv-meter-row">
                  <span className="srv-meter-label">交换</span>
                  <div className="srv-meter-track">
                    <div
                      className={`srv-meter-fill ${meterTone(stats?.swap_pct || 0)}`}
                      style={{ width: `${Math.min(100, Math.max(0, stats?.swap_pct || 0))}%` }}
                    />
                  </div>
                  <span className="srv-meter-val srv-num">
                    {stats
                      ? stats.swap_total > 0
                        ? `${stats.swap_pct.toFixed(1)}% · ${formatBytesShort(stats.swap_used)}/${formatBytesShort(stats.swap_total)}`
                        : '未启用'
                      : '--'}
                  </span>
                </div>
              </div>
            </section>

            {/* Real-time Network Traffic Chart */}
            <section className="srv-card">
              <div className="srv-card-head">
                <div className="srv-net-rates srv-num">
                  <span className="srv-rate-tx" title="实时上传速率">
                    <ArrowUp size={12} />
                    {formatRateShort(activeNic?.tx_bytes_rate || 0)}
                  </span>
                  <span className="srv-rate-rx" title="实时下载速率">
                    <ArrowDown size={12} />
                    {formatRateShort(activeNic?.rx_bytes_rate || 0)}
                  </span>
                </div>
                {stats?.net_interfaces && stats.net_interfaces.length > 0 && (
                  <select
                    className="select-sm srv-nic-select"
                    value={activeNic?.name || ''}
                    onChange={(e) => setSelectedNic(e.target.value)}
                    title="切换监控网卡"
                  >
                    {stats.net_interfaces.map((n) => (
                      <option key={n.name} value={n.name}>
                        {n.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="srv-chart-box">
                <div className="srv-chart-yaxis srv-num">
                  <span>{formatRateShort(netPeak)}</span>
                  <span>{formatRateShort(netPeak / 2)}</span>
                  <span>0</span>
                </div>
                <svg className="srv-chart-svg" viewBox="0 0 270 76" preserveAspectRatio="none">
                  <line x1="0" y1="19" x2="270" y2="19" className="srv-grid-line" />
                  <line x1="0" y1="38" x2="270" y2="38" className="srv-grid-line" />
                  <line x1="0" y1="57" x2="270" y2="57" className="srv-grid-line" />
                  {activeNetSeries.map((pt, i) => {
                    const slotW = 270 / MAX_HISTORY;
                    const x = (MAX_HISTORY - activeNetSeries.length + i) * slotW;
                    const txH = Math.max(pt.tx > 0 ? 1.5 : 0, (pt.tx / netPeak) * 72);
                    const rxH = Math.max(pt.rx > 0 ? 1.5 : 0, (pt.rx / netPeak) * 72);
                    return (
                      <g key={i}>
                        {rxH > 0 && (
                          <rect
                            x={x + 0.5}
                            y={75 - rxH}
                            width={Math.max(1.5, slotW - 1.2)}
                            height={rxH}
                            className="srv-bar-rx"
                            rx="1"
                          />
                        )}
                        {txH > 0 && (
                          <rect
                            x={x + 0.5}
                            y={75 - txH}
                            width={Math.max(1.5, slotW - 1.2)}
                            height={txH}
                            className="srv-bar-tx"
                            rx="1"
                          />
                        )}
                      </g>
                    );
                  })}
                </svg>
              </div>

              {activeNic && (
                <div className="srv-card-foot srv-num">
                  <span>
                    <Network size={11} style={{ verticalAlign: -1, marginRight: 4 }} />
                    累计 ↑ {formatBytesShort(activeNic.tx_bytes)} · ↓ {formatBytesShort(activeNic.rx_bytes)}
                  </span>
                  {activeNic.ips && activeNic.ips[0] && <span>{activeNic.ips[0]}</span>}
                </div>
              )}
            </section>

            {/* Real-time Ping Latency Chart */}
            <section className="srv-card">
              <div className="srv-card-head">
                <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                  <span className="srv-ping-now srv-num">
                    {latency !== null ? `${latency} ms` : '-- ms'}
                  </span>
                  <span className="srv-card-sub">{routeLabel}</span>
                </div>
                <span className="srv-card-sub srv-num">
                  低 {latencyStats.min} · 均 {latencyStats.avg} · 高 {latencyStats.max} ms
                </span>
              </div>

              <div className="srv-chart-box">
                <div className="srv-chart-yaxis srv-num">
                  <span>{latencyStats.max}ms</span>
                  <span>{Math.round(latencyStats.max / 2)}ms</span>
                  <span>0</span>
                </div>
                <svg className="srv-chart-svg" viewBox="0 0 270 76" preserveAspectRatio="none">
                  <line x1="0" y1="19" x2="270" y2="19" className="srv-grid-line" />
                  <line x1="0" y1="38" x2="270" y2="38" className="srv-grid-line" />
                  <line x1="0" y1="57" x2="270" y2="57" className="srv-grid-line" />
                  {latencyHistory.slice(-MAX_HISTORY).map((ms, i, arr) => {
                    const slotW = 270 / MAX_HISTORY;
                    const x = (MAX_HISTORY - arr.length + i) * slotW;
                    const h = Math.max(2, (ms / latencyStats.max) * 72);
                    return (
                      <rect
                        key={i}
                        x={x + 0.5}
                        y={75 - h}
                        width={Math.max(1.5, slotW - 1.2)}
                        height={h}
                        className="srv-bar-ping"
                        rx="1"
                      />
                    );
                  })}
                </svg>
              </div>
            </section>

            {/* Monthly Billing-Cycle Traffic Accounting Card */}
            <section className="srv-card srv-traffic-card">
              <div className="srv-card-head">
                <div className="srv-traffic-head-left">
                  <span className="srv-card-title">
                    <Calendar size={12} style={{ verticalAlign: -1, marginRight: 5 }} />
                    流量统计
                  </span>
                  {traffic && (
                    <span
                      className="badge badge-muted srv-num srv-traffic-range"
                      title={`账单重置日：每月 ${traffic.config.reset_day || 1} 号${
                        (traffic.config.reset_day || 1) === 1 ? '（自然月）' : ''
                      } · 下次重置：${traffic.cycle_end}`}
                    >
                      {formatCycleRangeShort(traffic.cycle_start, traffic.cycle_end)} · 剩 {traffic.days_left} 天
                    </span>
                  )}
                </div>
                <div className="srv-traffic-head-right">
                  {traffic?.interface && (
                    <span className="srv-card-sub srv-mono-nic" title={`统计网卡：${traffic.interface}`}>
                      {traffic.interface}
                    </span>
                  )}
                  {traffic && onUpdateTrafficConfig && (
                    <button
                      type="button"
                      className="btn btn-sm srv-traffic-cfg-btn"
                      onClick={openTrafficSettings}
                      title="配置流量重置日、月流量限额、计费口径与初始校准"
                    >
                      <Settings size={11} />
                      <span>设置</span>
                    </button>
                  )}
                </div>
              </div>

              {traffic ? (
                <>
                  <div className="srv-traffic-grid srv-num">
                    <div className="srv-traffic-metric">
                      <span className="srv-traffic-label tx">
                        <ArrowUp size={11} />
                        本周期出站
                      </span>
                      <span className="srv-traffic-val tx">{formatBytesShort(traffic.cycle.tx_bytes)}</span>
                    </div>
                    <div className="srv-traffic-metric">
                      <span className="srv-traffic-label rx">
                        <ArrowDown size={11} />
                        本周期入站
                      </span>
                      <span className="srv-traffic-val rx">{formatBytesShort(traffic.cycle.rx_bytes)}</span>
                    </div>
                    <div className="srv-traffic-metric">
                      <span className="srv-traffic-label total">
                        {billingModeLabel(traffic.config.billing_mode)}
                      </span>
                      <span className="srv-traffic-val total">{formatBytesShort(traffic.billed_bytes)}</span>
                    </div>
                  </div>

                  {traffic.config.quota_bytes && traffic.config.quota_bytes > 0 ? (
                    <div className="srv-traffic-quota">
                      <div className="srv-meter-track">
                        <div
                          className={`srv-meter-fill ${meterTone(traffic.used_pct)}`}
                          style={{ width: `${Math.min(100, Math.max(0, traffic.used_pct))}%` }}
                        />
                      </div>
                      <div className="srv-traffic-quota-meta srv-num">
                        <span>
                          已用 {formatBytesShort(traffic.billed_bytes)} / {formatBytesShort(traffic.config.quota_bytes)}
                        </span>
                        <span className={`srv-traffic-pct ${meterTone(traffic.used_pct)}`}>
                          {traffic.used_pct.toFixed(1)}%
                        </span>
                      </div>
                    </div>
                  ) : null}

                  <div className="srv-card-foot srv-num srv-traffic-foot">
                    <span>
                      今日 ↑ {formatBytesShort(traffic.today.tx_bytes)} · ↓ {formatBytesShort(traffic.today.rx_bytes)}
                    </span>
                    <span>
                      {traffic.prev_cycle.rx_bytes + traffic.prev_cycle.tx_bytes > 0
                        ? `上周期 ↑ ${formatBytesShort(traffic.prev_cycle.tx_bytes)} · ↓ ${formatBytesShort(traffic.prev_cycle.rx_bytes)}`
                        : `重置日：每月 ${traffic.config.reset_day || 1} 号${(traffic.config.reset_day || 1) === 1 ? '（自然月）' : ''}`}
                    </span>
                  </div>

                  {traffic.year && (
                    <div
                      className="srv-traffic-annual srv-num"
                      title={
                        traffic.prev_year && traffic.prev_year.rx_bytes + traffic.prev_year.tx_bytes > 0
                          ? `去年累计：↑ ${formatBytesShort(traffic.prev_year.tx_bytes)} · ↓ ${formatBytesShort(traffic.prev_year.rx_bytes)}`
                          : `${traffic.year_label || new Date().getFullYear()} 全年累计（重启/升级不丢，按「${billingModeLabel(traffic.config.billing_mode)}」计算合计）`
                      }
                    >
                      <span className="srv-traffic-annual-tag">
                        {traffic.year_label || new Date().getFullYear()} 年度
                      </span>
                      <div className="srv-traffic-annual-vals">
                        <span className="tx">↑ {formatBytesShort(traffic.year.tx_bytes)}</span>
                        <span className="sep">·</span>
                        <span className="rx">↓ {formatBytesShort(traffic.year.rx_bytes)}</span>
                        <span className="sep">·</span>
                        <span className="total">
                          合计 {formatBytesShort(traffic.year_billed_bytes ?? traffic.year.rx_bytes + traffic.year.tx_bytes)}
                        </span>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <div className="srv-traffic-upgrade-hint">
                  <span>升级被控端后即可开启抗重启月度流量统计、自定义重置日与限额预警。</span>
                  {onRequestUpgrade && (
                    <button type="button" className="btn btn-sm btn-primary" onClick={onRequestUpgrade}>
                      <ArrowUpCircle size={12} />
                      升级被控端
                    </button>
                  )}
                </div>
              )}
            </section>
          </div>

          {/* Right Column: Top Processes + Disk Partitions */}
          <div className="srv-col">
            {/* Top Processes Table */}
            <section className="srv-card">
              <div className="srv-card-head">
                <span className="srv-card-title">实时进程 TOP 10</span>
                <div className="srv-sort-seg">
                  <button
                    type="button"
                    className={`srv-sort-btn ${procSort === 'cpu' ? 'active' : ''}`}
                    onClick={() => setProcSort('cpu')}
                  >
                    按 CPU
                  </button>
                  <button
                    type="button"
                    className={`srv-sort-btn ${procSort === 'mem' ? 'active' : ''}`}
                    onClick={() => setProcSort('mem')}
                  >
                    按内存
                  </button>
                </div>
              </div>

              <div className="srv-table-wrap">
                <table className="srv-table srv-proc-table">
                  <thead>
                    <tr>
                      <th style={{ width: 74 }}>内存</th>
                      <th style={{ width: 58 }}>CPU</th>
                      <th>命令</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sortedProcesses.length === 0 ? (
                      <tr>
                        <td colSpan={3} className="srv-table-empty">
                          {loading ? '正在读取进程列表...' : '暂无活跃进程数据'}
                        </td>
                      </tr>
                    ) : (
                      sortedProcesses.map((p) => (
                        <tr key={p.pid} title={`PID ${p.pid} · ${p.cmd}`}>
                          <td className="srv-num srv-cell-mem">
                            <span
                              className="srv-cell-heat mem"
                              style={{ width: `${Math.min(100, p.mem_pct * 2)}%` }}
                            />
                            <span className="srv-cell-txt">{formatBytesShort(p.mem_bytes)}</span>
                          </td>
                          <td className="srv-num srv-cell-cpu">
                            <span
                              className="srv-cell-heat cpu"
                              style={{ width: `${Math.min(100, p.cpu_pct)}%` }}
                            />
                            <span className="srv-cell-txt">{p.cpu_pct.toFixed(1)}%</span>
                          </td>
                          <td className="srv-cell-cmd">
                            <span className="srv-proc-name">{p.name}</span>
                            {p.cmd && p.cmd !== p.name && (
                              <span className="srv-proc-args"> {p.cmd}</span>
                            )}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Disk Mounts Table */}
            <section className="srv-card">
              <div className="srv-card-head">
                <span className="srv-card-title">
                  <HardDrive size={12} style={{ verticalAlign: -1, marginRight: 5 }} />
                  磁盘存储挂载
                </span>
                <span className="srv-card-sub srv-num">{stats?.disks?.length || 0} 个分区</span>
              </div>

              <div className="srv-table-wrap">
                <table className="srv-table srv-disk-table">
                  <thead>
                    <tr>
                      <th>路径</th>
                      <th style={{ width: 120, textAlign: 'right' }}>可用 / 大小</th>
                      <th style={{ width: 82, textAlign: 'right' }}>已用</th>
                    </tr>
                  </thead>
                  <tbody>
                    {!stats?.disks || stats.disks.length === 0 ? (
                      <tr>
                        <td colSpan={3} className="srv-table-empty">
                          {loading ? '正在读取挂载分区...' : '暂无分区数据'}
                        </td>
                      </tr>
                    ) : (
                      stats.disks.map((d) => (
                        <tr key={d.mount} title={`${d.device || ''} (${d.fs_type || ''}) → ${d.mount}`}>
                          <td className="srv-disk-mount">{d.mount}</td>
                          <td className="srv-num" style={{ textAlign: 'right' }}>
                            {formatBytesShort(d.avail_bytes)} / {formatBytesShort(d.total_bytes)}
                          </td>
                          <td>
                            <div className="srv-disk-usage">
                              <div className="srv-disk-bar">
                                <div
                                  className={`srv-meter-fill ${meterTone(d.used_pct)}`}
                                  style={{ width: `${Math.min(100, d.used_pct)}%` }}
                                />
                              </div>
                              <span className="srv-disk-pct srv-num">{d.used_pct.toFixed(0)}%</span>
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        </div>
      </div>

      {/* Monthly Traffic Billing & Calibration Modal (Explicit X / Cancel dismissal only) */}
      {showTrafficModal && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: 492 }}>
            <div className="modal-title" style={{ marginBottom: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                <span className="settings-nav-icon blue">
                  <Calendar size={14} />
                </span>
                <span>月度流量统计设置 — {stats?.hostname || deviceName}</span>
              </div>
              <button
                type="button"
                className="btn btn-icon"
                onClick={() => !savingTraffic && setShowTrafficModal(false)}
                disabled={savingTraffic}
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
                    disabled={savingTraffic}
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
                    disabled={savingTraffic}
                  >
                    <option value="">自动（主网卡 {activeNic?.name || ''}）</option>
                    {(stats?.net_interfaces || []).map((n) => (
                      <option key={n.name} value={n.name}>
                        {n.name}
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
                    disabled={savingTraffic}
                    placeholder="例如 1000（留空不显示上限进度条）"
                    value={cfgQuotaVal}
                    onChange={(e) => setCfgQuotaVal(e.target.value)}
                  />
                  <select
                    style={{ width: 82 }}
                    value={cfgQuotaUnit}
                    disabled={savingTraffic}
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
                      disabled={savingTraffic}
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
                  disabled={savingTraffic}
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
                        disabled={savingTraffic}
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
                        disabled={savingTraffic}
                        value={cfgCalibRxGB}
                        onChange={(e) => setCfgCalibRxGB(e.target.value)}
                      />
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    {activeNic && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={savingTraffic}
                        onClick={() => {
                          setCfgCalibTxGB((activeNic.tx_bytes / GIB).toFixed(2));
                          setCfgCalibRxGB((activeNic.rx_bytes / GIB).toFixed(2));
                        }}
                        title="把当前网卡的开机累计流量直接填入上方"
                      >
                        填入开机累计（↑ {formatBytesShort(activeNic.tx_bytes)} / ↓ {formatBytesShort(activeNic.rx_bytes)}）
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={savingTraffic}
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

            {trafficSaveErr && (
              <div className="modal-feedback err" style={{ marginTop: 0, marginBottom: 10 }}>
                {trafficSaveErr}
              </div>
            )}

            <div className="modal-footer">
              <button
                type="button"
                className="btn"
                disabled={savingTraffic}
                onClick={() => setShowTrafficModal(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn btn-primary"
                style={{ width: 98, justifyContent: 'center' }}
                disabled={savingTraffic}
                onClick={() => void handleSaveTrafficConfig()}
              >
                {savingTraffic ? '保存中...' : '保存设置'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
