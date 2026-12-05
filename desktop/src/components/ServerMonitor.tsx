import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  ArrowUpCircle,
  Check,
  Copy,
  Cpu,
  HardDrive,
  MemoryStick,
  Network,
  RefreshCw,
  Server,
  Terminal as TerminalIcon,
} from 'lucide-react';
import { SysStats } from '../lib/protocol';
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
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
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
    </div>
  );
};
