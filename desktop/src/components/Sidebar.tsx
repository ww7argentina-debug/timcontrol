import React, { useEffect, useMemo, useState } from 'react';
import {
  Globe,
  KeyRound,
  Laptop,
  Monitor,
  MoreHorizontal,
  Plus,
  Radio,
  RefreshCw,
  Server,
  Settings,
  Trash2,
  Wifi,
} from 'lucide-react';
import { DeviceInfo } from '../lib/protocol';
import { RouteMode } from '../types';

interface SidebarProps {
  isMac: boolean;
  devices: DeviceInfo[];
  savedSecretIds: Record<string, string>;
  hasRelay: boolean;
  relayConnected: boolean;
  relayStatusText: string;
  scanningLan: boolean;
  scanHint?: string;
  onScanLan: () => void;
  onOpenSettings: () => void;
  onOpenAddManual: () => void;
  onConnect: (device: DeviceInfo, mode: RouteMode) => void;
  onEditSecret: (device: DeviceInfo) => void;
  onOpenRDP: (device: DeviceInfo) => void;
  onRemoveManual: (id: string) => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  isMac,
  devices,
  savedSecretIds,
  hasRelay,
  relayConnected,
  relayStatusText,
  scanningLan,
  scanHint,
  onScanLan,
  onOpenSettings,
  onOpenAddManual,
  onConnect,
  onEditSecret,
  onOpenRDP,
  onRemoveManual,
}) => {
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);

  useEffect(() => {
    if (!openMenuId) return;
    const close = () => setOpenMenuId(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [openMenuId]);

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
              {items.map((dev) => {
                const hasSavedKey = Boolean(savedSecretIds[dev.id] || dev.access_secret);
                const menuOpen = openMenuId === dev.id;
                return (
                  <div
                    key={dev.id}
                    className="device-card"
                    style={{ position: 'relative' }}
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
                        title={
                          hasSavedKey
                            ? '已记住本机密钥，点击自动按最优线路连接（在家直连局域网，外出自动切 VPS）'
                            : '输入访问密钥并按最优线路连接'
                        }
                        onClick={() => onConnect(dev, 'auto')}
                      >
                        <KeyRound size={12} />
                        密钥连接
                      </button>

                      <button
                        className="btn btn-sm"
                        style={{ padding: '4px 8px' }}
                        title="修改密钥与高级连接选项"
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpenMenuId(menuOpen ? null : dev.id);
                        }}
                      >
                        <MoreHorizontal size={14} />
                      </button>
                    </div>

                    {menuOpen && (
                      <div
                        className="card-menu-popover"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          className="card-menu-item"
                          onClick={() => {
                            setOpenMenuId(null);
                            onEditSecret(dev);
                          }}
                        >
                          <KeyRound size={13} />
                          <span>{hasSavedKey ? '修改此设备密钥' : '设置此设备密钥'}</span>
                        </button>

                        {dev.lan_ips && dev.lan_ips.length > 0 && (
                          <button
                            className="card-menu-item"
                            onClick={() => {
                              setOpenMenuId(null);
                              onConnect(dev, 'lan');
                            }}
                          >
                            <Wifi size={13} />
                            <span>强制仅局域网直连 (LAN)</span>
                          </button>
                        )}

                        {(hasRelay || dev.source === 'relay') && (
                          <button
                            className="card-menu-item"
                            onClick={() => {
                              setOpenMenuId(null);
                              onConnect(dev, 'relay');
                            }}
                          >
                            <Globe size={13} />
                            <span>强制走海外 VPS 中继</span>
                          </button>
                        )}

                        {dev.lan_ips && dev.lan_ips.length > 0 && dev.os === 'windows' && (
                          <>
                            <div className="card-menu-divider" />
                            <button
                              className="card-menu-item"
                              onClick={() => {
                                setOpenMenuId(null);
                                onOpenRDP(dev);
                              }}
                            >
                              <Monitor size={13} />
                              <span>应急微软 RDP (3389)</span>
                            </button>
                          </>
                        )}

                        {dev.source === 'manual' && (
                          <>
                            <div className="card-menu-divider" />
                            <button
                              className="card-menu-item danger"
                              onClick={() => {
                                setOpenMenuId(null);
                                onRemoveManual(dev.id);
                              }}
                            >
                              <Trash2 size={13} />
                              <span>删除此手动主机</span>
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>
    </aside>
  );
};
