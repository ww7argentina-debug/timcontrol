import React, { useMemo } from 'react';
import {
  Laptop,
  Monitor,
  Plus,
  Radio,
  RefreshCw,
  Server,
  Settings,
  Trash2,
  Wifi,
  Globe,
} from 'lucide-react';
import { DeviceInfo } from '../lib/protocol';
import { RouteMode } from '../types';

interface SidebarProps {
  isMac: boolean;
  devices: DeviceInfo[];
  relayConnected: boolean;
  relayStatusText: string;
  scanningLan: boolean;
  scanHint?: string;
  onScanLan: () => void;
  onOpenSettings: () => void;
  onOpenAddManual: () => void;
  onConnect: (device: DeviceInfo, mode: RouteMode) => void;
  onOpenRDP: (device: DeviceInfo) => void;
  onRemoveManual: (id: string) => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  isMac,
  devices,
  relayConnected,
  relayStatusText,
  scanningLan,
  scanHint,
  onScanLan,
  onOpenSettings,
  onOpenAddManual,
  onConnect,
  onOpenRDP,
  onRemoveManual,
}) => {
  const grouped = useMemo(() => {
    const map = new Map<string, DeviceInfo[]>();
    for (const d of devices) {
      const g = d.group || '默认分组';
      const arr = map.get(g) || [];
      arr.push(d);
      map.set(g, arr);
    }
    return Array.from(map.entries());
  }, [devices]);

  const renderOsIcon = (os: string) => {
    if (os === 'windows') return <Monitor size={15} color="#60a5fa" />;
    if (os === 'linux') return <Server size={15} color="#fb923c" />;
    return <Laptop size={15} color="#a78bfa" />;
  };

  return (
    <aside className="sidebar">
      <div className={`sidebar-drag ${isMac ? 'mac-inset' : ''}`}>
        <div className="brand">
          <img
            src="./icon.png"
            alt="TIM control"
            style={{ width: 32, height: 32, borderRadius: 7, display: 'block' }}
          />
          <span>TIM control</span>
        </div>
        <button className="btn btn-icon no-drag" title="中继与安全设置" onClick={onOpenSettings}>
          <Settings size={15} />
        </button>
      </div>

      <div className="relay-banner">
        <div className="relay-status" title={relayStatusText}>
          <span className={`dot ${relayConnected ? 'online' : 'warn'}`} />
          <span>{relayStatusText}</span>
        </div>
        <button className="btn btn-sm" onClick={onOpenSettings}>
          配置
        </button>
      </div>

      <div className="sidebar-actions">
        <button className="btn" style={{ flex: 1 }} onClick={onScanLan} disabled={scanningLan}>
          <Radio size={13} />
          {scanningLan ? '扫描中...' : '扫描局域网'}
        </button>
        <button className="btn btn-primary" onClick={onOpenAddManual}>
          <Plus size={13} />
          添加主机
        </button>
      </div>

      {scanHint && (
        <div
          style={{
            margin: '0 12px 6px',
            padding: '6px 9px',
            borderRadius: 7,
            background: 'rgba(59, 130, 246, 0.1)',
            border: '1px solid rgba(59, 130, 246, 0.22)',
            color: 'var(--text-secondary)',
            fontSize: 11,
            lineHeight: 1.4,
          }}
        >
          {scanHint}
        </div>
      )}

      <div className="sidebar-list">
        {grouped.length === 0 ? (
          <div style={{ padding: '28px 12px', textAlign: 'center', color: 'var(--text-muted)', lineHeight: 1.6 }}>
            <RefreshCw size={22} style={{ marginBottom: 8, opacity: 0.5 }} />
            <div>暂未发现设备</div>
            <div style={{ fontSize: 11, marginTop: 4 }}>
              点击「扫描局域网」或配置海外 VPS 中继，即可自动列出家里和云端设备。
            </div>
          </div>
        ) : (
          grouped.map(([groupName, items]) => (
            <div key={groupName}>
              <div className="group-title">
                <span>{groupName}</span>
                <span>{items.length}</span>
              </div>
              {items.map((dev) => (
                <div
                  key={dev.id}
                  className="device-card"
                  onClick={() => onConnect(dev, 'auto')}
                >
                  <div className="device-card-top">
                    <div className="device-name-wrap">
                      <span className={`dot ${dev.online ? 'online' : 'offline'}`} />
                      {renderOsIcon(dev.os)}
                      <span className="device-name">{dev.name}</span>
                    </div>
                    {dev.privilege_label && (
                      <span className={`badge ${dev.privileged ? 'badge-purple' : 'badge-muted'}`}>
                        {dev.privilege_label}
                      </span>
                    )}
                  </div>

                  <div className="device-meta">
                    <span>{dev.os}/{dev.arch}</span>
                    {dev.lan_ips && dev.lan_ips[0] && (
                      <span>· {dev.lan_ips[0]}</span>
                    )}
                    {dev.ipv6s && dev.ipv6s.length > 0 && (
                      <span className="badge badge-green">IPv6</span>
                    )}
                    {dev.source === 'manual' && (
                      <span className="badge badge-muted">手动</span>
                    )}
                  </div>

                  <div className="device-route-btns" onClick={(e) => e.stopPropagation()}>
                    <button
                      className="btn btn-sm btn-primary"
                      style={{ flex: 1 }}
                      onClick={() => onConnect(dev, 'auto')}
                    >
                      智能连接
                    </button>
                    {dev.lan_ips?.length > 0 && (
                      <button
                        className="btn btn-sm"
                        title="强制局域网直连"
                        onClick={() => onConnect(dev, 'lan')}
                      >
                        <Wifi size={12} />
                        LAN
                      </button>
                    )}
                    {dev.lan_ips?.length > 0 && dev.os === 'windows' && (
                      <button
                        className="btn btn-sm"
                        title="应急使用微软原生 RDP (3389) 连接未安装被控端的局域网 Windows"
                        onClick={() => onOpenRDP(dev)}
                      >
                        RDP
                      </button>
                    )}
                    {dev.source === 'relay' && (
                      <button
                        className="btn btn-sm"
                        title="强制走 VPS 加密中继"
                        onClick={() => onConnect(dev, 'relay')}
                      >
                        <Globe size={12} />
                        中继
                      </button>
                    )}
                    {dev.source === 'manual' && (
                      <button
                        className="btn btn-sm btn-danger"
                        title="删除手动主机"
                        onClick={() => onRemoveManual(dev.id)}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          ))
        )}
      </div>
    </aside>
  );
};
