import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUpCircle,
  ClipboardCopy,
  FolderOpen,
  Globe,
  KeyRound,
  Lock,
  Maximize2,
  Minimize2,
  Monitor,
  RefreshCw,
  ShieldAlert,
  Terminal as TerminalIcon,
  Wifi,
} from 'lucide-react';
import { TimControlSession, SessionStatus } from '../lib/connection';
import { MacKeymapMode, mapKeyboardCode } from '../lib/keymap';
import { FileResp, FramePacket, HostInfo } from '../lib/protocol';
import { AppSettings, OpenTab } from '../types';
import { RemoteTerminal } from './RemoteTerminal';
import { FileManager } from './FileManager';

interface RemoteWorkspaceProps {
  tab: OpenTab;
  visible: boolean;
  isMac: boolean;
  settings: AppSettings;
  onChangeView: (view: 'desktop' | 'terminal' | 'files') => void;
}

type QualityPreset = 'lan-hd' | 'balanced' | 'travel';

const PRESETS: Record<QualityPreset, { label: string; quality: number; max_fps: number; scale: number }> = {
  'lan-hd': { label: '超清 (局域网)', quality: 82, max_fps: 30, scale: 1.0 },
  balanced: { label: '均衡 (默认)', quality: 65, max_fps: 24, scale: 1.0 },
  travel: { label: '流畅 (外出/弱网)', quality: 45, max_fps: 18, scale: 0.75 },
};

export const RemoteWorkspace: React.FC<RemoteWorkspaceProps> = ({
  tab,
  visible,
  isMac,
  settings,
  onChangeView,
}) => {
  const [status, setStatus] = useState<SessionStatus>('connecting');
  const [statusDetail, setStatusDetail] = useState('正在初始化连接...');
  const [transport, setTransport] = useState<'LAN' | 'Relay' | undefined>(undefined);
  const [latency, setLatency] = useState<number | null>(null);
  const [hostInfo, setHostInfo] = useState<HostInfo | null>(null);
  const [displayIdx, setDisplayIdx] = useState(0);
  const [preset, setPreset] = useState<QualityPreset>('balanced');
  const [keymapMode, setKeymapMode] = useState<MacKeymapMode>(settings.macKeymapMode);
  const [fullscreen, setFullscreen] = useState(false);
  const [fpsCount, setFpsCount] = useState(0);
  const [upgradeBanner, setUpgradeBanner] = useState('');
  const [upgradingAgent, setUpgradingAgent] = useState(false);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sessionRef = useRef<TimControlSession | null>(null);
  const frameCounterRef = useRef(0);
  const lastMoveTsRef = useRef(0);

  const termDataListenersRef = useRef<Set<(id: string, b64: string) => void>>(new Set());
  const termCloseListenersRef = useRef<Set<(id: string, reason: string) => void>>(new Set());
  const fileListenersRef = useRef<Set<(resp: FileResp) => void>>(new Set());

  const registerTermData = useCallback((fn: (id: string, b64: string) => void) => {
    termDataListenersRef.current.add(fn);
    return () => {
      termDataListenersRef.current.delete(fn);
    };
  }, []);

  const registerTermClose = useCallback((fn: (id: string, reason: string) => void) => {
    termCloseListenersRef.current.add(fn);
    return () => {
      termCloseListenersRef.current.delete(fn);
    };
  }, []);

  const registerFileListener = useCallback((fn: (resp: FileResp) => void) => {
    fileListenersRef.current.add(fn);
    return () => {
      fileListenersRef.current.delete(fn);
    };
  }, []);

  const paintFrame = useCallback(async (pkt: FramePacket) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (canvas.width !== pkt.width || canvas.height !== pkt.height) {
      canvas.width = pkt.width;
      canvas.height = pkt.height;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const bitmaps = await Promise.all(
      pkt.rects.map(async (r) => {
        const blob = new Blob([r.data as BlobPart], { type: r.codec === 1 ? 'image/png' : 'image/jpeg' });
        const bmp = await createImageBitmap(blob);
        return { rect: r, bmp };
      })
    );
    for (const { rect, bmp } of bitmaps) {
      ctx.drawImage(bmp, rect.x, rect.y, rect.w, rect.h);
      bmp.close();
    }
    frameCounterRef.current += 1;
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setFpsCount(frameCounterRef.current);
      frameCounterRef.current = 0;
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const sess = new TimControlSession(
      {
        device: tab.device,
        accessSecret: tab.accessSecret,
        relayUrl: settings.relayUrl,
        relaySecret: settings.relaySecret,
        routeMode: tab.routeMode,
      },
      {
        onStatus: (st, detail, tr) => {
          setStatus(st);
          if (detail) setStatusDetail(detail);
          if (tr) {
            setTransport(tr);
            // Auto-tune default preset: LAN -> HD, Relay -> Balanced
            if (st === 'connected') {
              setPreset(tr === 'LAN' ? 'lan-hd' : 'balanced');
            }
          }
        },
        onHostInfo: (info) => setHostInfo(info),
        onFrame: (pkt) => {
          void paintFrame(pkt);
        },
        onClipboard: (text) => {
          if (window.timcontrol) {
            void window.timcontrol.writeClipboard(text);
          } else if (navigator.clipboard) {
            void navigator.clipboard.writeText(text).catch(() => {});
          }
        },
        onTermData: (id, b64) => {
          termDataListenersRef.current.forEach((fn) => fn(id, b64));
        },
        onTermClose: (id, reason) => {
          termCloseListenersRef.current.forEach((fn) => fn(id, reason));
        },
        onFileResp: (resp) => {
          fileListenersRef.current.forEach((fn) => fn(resp));
        },
        onControlResp: (resp) => {
          if (resp.op === 'upgrade') {
            setUpgradingAgent(false);
            if (resp.ok) {
              setUpgradeBanner(
                resp.restarting
                  ? `${resp.message || '升级成功'}，被控端正在自动重启服务并重连...`
                  : resp.message || '当前已是最新版本'
              );
            } else {
              setUpgradeBanner(`远程升级失败: ${resp.error || '未知错误'}`);
            }
            window.setTimeout(() => setUpgradeBanner(''), 8000);
          }
        },
        onLatency: (ms) => setLatency(ms),
      }
    );
    sessionRef.current = sess;
    void sess.connect();

    return () => {
      sess.disconnect();
      sessionRef.current = null;
    };
  }, [tab.tabId, tab.device, tab.accessSecret, tab.routeMode, settings.relayUrl, settings.relaySecret, paintFrame]);

  // Sync streaming config whenever view, visibility, preset, or display changes
  useEffect(() => {
    if (status !== 'connected' || !sessionRef.current) return;
    const p = PRESETS[preset];
    const shouldPause = !visible || tab.activeView !== 'desktop';
    sessionRef.current.sendConfig({
      display_index: displayIdx,
      quality: p.quality,
      max_fps: p.max_fps,
      scale: p.scale,
      pause_video: shouldPause,
      request_keyframe: !shouldPause,
    });
  }, [status, visible, tab.activeView, preset, displayIdx]);

  const computeNormalizedCoords = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
    return { x, y };
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (status !== 'connected' || !sessionRef.current) return;
    const now = performance.now();
    if (now - lastMoveTsRef.current < 16) return; // cap at ~60Hz
    lastMoveTsRef.current = now;
    const { x, y } = computeNormalizedCoords(e);
    sessionRef.current.sendInput({ kind: 'mouse_move', x, y });
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    viewportRef.current?.focus();
    if (status !== 'connected' || !sessionRef.current) return;
    const { x, y } = computeNormalizedCoords(e);
    sessionRef.current.sendInput({ kind: 'mouse_down', button: e.button, x, y });
  };

  const handleMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    if (status !== 'connected' || !sessionRef.current) return;
    const { x, y } = computeNormalizedCoords(e);
    sessionRef.current.sendInput({ kind: 'mouse_up', button: e.button, x, y });
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (status !== 'connected' || !sessionRef.current) return;
    sessionRef.current.sendInput({ kind: 'mouse_wheel', dx: e.deltaX, dy: e.deltaY });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (tab.activeView !== 'desktop' || status !== 'connected' || !sessionRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    const mappedCode = mapKeyboardCode(e.code, isMac, keymapMode);
    sessionRef.current.sendInput({
      kind: 'key_down',
      code: mappedCode,
      key: e.key,
      modifiers: {
        ctrl: e.ctrlKey,
        alt: e.altKey,
        shift: e.shiftKey,
        meta: e.metaKey,
      },
    });
  };

  const handleKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (tab.activeView !== 'desktop' || status !== 'connected' || !sessionRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    const mappedCode = mapKeyboardCode(e.code, isMac, keymapMode);
    sessionRef.current.sendInput({
      kind: 'key_up',
      code: mappedCode,
      key: e.key,
      modifiers: {
        ctrl: e.ctrlKey,
        alt: e.altKey,
        shift: e.shiftKey,
        meta: e.metaKey,
      },
    });
  };

  const handlePushClipboard = async () => {
    if (!sessionRef.current) return;
    let text = '';
    if (window.timcontrol) {
      text = await window.timcontrol.readClipboard();
    } else if (navigator.clipboard) {
      text = await navigator.clipboard.readText().catch(() => '');
    }
    if (text) {
      sessionRef.current.sendClipboard(text);
    }
  };

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) {
      void rootRef.current?.requestFullscreen().then(() => setFullscreen(true)).catch(() => {});
    } else {
      void document.exitFullscreen().then(() => setFullscreen(false)).catch(() => {});
    }
  };

  const isWinlogon = hostInfo?.desktop_status?.toLowerCase().includes('winlogon');

  return (
    <div
      ref={rootRef}
      className="workspace-root"
      style={{ display: visible ? 'flex' : 'none' }}
    >
      <div className="session-toolbar">
        <div className="toolbar-group">
          <div className="seg-control">
            <button
              className={`seg-btn ${tab.activeView === 'desktop' ? 'active' : ''}`}
              onClick={() => onChangeView('desktop')}
            >
              <Monitor size={13} />
              远程桌面
            </button>
            <button
              className={`seg-btn ${tab.activeView === 'terminal' ? 'active' : ''}`}
              onClick={() => onChangeView('terminal')}
            >
              <TerminalIcon size={13} />
              管理员终端
            </button>
            <button
              className={`seg-btn ${tab.activeView === 'files' ? 'active' : ''}`}
              onClick={() => onChangeView('files')}
            >
              <FolderOpen size={13} />
              全盘文件
            </button>
          </div>

          {transport && (
            <span className={`badge ${transport === 'LAN' ? 'badge-green' : 'badge-blue'}`}>
              {transport === 'LAN' ? <Wifi size={11} /> : <Globe size={11} />}
              {transport === 'LAN' ? 'LAN 直连' : 'VPS 中继'}
              {latency !== null ? ` · ${latency}ms` : ''}
            </span>
          )}

          {hostInfo && (
            <span className={`badge ${hostInfo.privileged ? 'badge-purple' : 'badge-amber'}`}>
              {hostInfo.privilege_label}
            </span>
          )}

          {tab.activeView === 'desktop' && status === 'connected' && (
            <span className="badge badge-muted">{fpsCount} FPS</span>
          )}

          {isWinlogon && (
            <span className="badge badge-amber" title="当前处于 Windows 安全桌面（UAC/锁屏）">
              <ShieldAlert size={11} />
              安全桌面 (UAC/锁屏)
            </span>
          )}
        </div>

        <div className="toolbar-group">
          {tab.activeView === 'desktop' && (
            <>
              {hostInfo && hostInfo.displays.length > 1 && (
                <select
                  className="select-sm"
                  value={displayIdx}
                  onChange={(e) => setDisplayIdx(Number(e.target.value))}
                  title="切换显示器"
                >
                  {hostInfo.displays.map((d) => (
                    <option key={d.index} value={d.index}>
                      显示器 {d.index + 1} ({d.width}x{d.height})
                    </option>
                  ))}
                </select>
              )}

              <select
                className="select-sm"
                value={preset}
                onChange={(e) => setPreset(e.target.value as QualityPreset)}
                title="画质与帧率策略"
              >
                {Object.entries(PRESETS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v.label}
                  </option>
                ))}
              </select>

              <button
                className={`btn btn-sm ${keymapMode === 'cmd-to-ctrl' ? 'btn-primary' : ''}`}
                title="切换 Mac Command 键映射到 Ctrl 还是 Win/Super"
                onClick={() => setKeymapMode((m) => (m === 'cmd-to-ctrl' ? 'raw' : 'cmd-to-ctrl'))}
              >
                <KeyRound size={12} />
                {keymapMode === 'cmd-to-ctrl' ? '⌘→Ctrl' : '⌘→Win'}
              </button>

              <button
                className="btn btn-sm"
                title="发送系统级 Ctrl+Alt+Del（需 Windows SYSTEM 服务权限）"
                onClick={() => sessionRef.current?.sendInput({ kind: 'action', action: 'ctrl_alt_del' })}
              >
                Ctrl+Alt+Del
              </button>

              <button
                className="btn btn-sm"
                title="锁定远程电脑屏幕"
                onClick={() => sessionRef.current?.sendInput({ kind: 'action', action: 'lock_screen' })}
              >
                <Lock size={12} />
              </button>

              <button
                className="btn btn-sm"
                title="把 Mac 剪贴板发送到远程电脑"
                onClick={() => void handlePushClipboard()}
              >
                <ClipboardCopy size={12} />
              </button>

              <button className="btn btn-sm" onClick={toggleFullscreen} title="切换全屏">
                {fullscreen ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
              </button>
            </>
          )}

          <button
            className="btn btn-sm"
            title="远程一键升级这台被控机上的 TimControl Agent（从 GitHub Releases 拉取最新版并自动重启服务）"
            disabled={status !== 'connected' || upgradingAgent}
            onClick={() => {
              if (!sessionRef.current) return;
              if (!window.confirm(`确定从 GitHub (${settings.githubRepo || 'ww7argentina-debug/timcontrol'}) 远程一键升级「${tab.device.name}」的被控端吗？`)) {
                return;
              }
              setUpgradingAgent(true);
              setUpgradeBanner('正在下发加密远程升级指令，请稍候...');
              sessionRef.current.requestAgentUpgrade(
                settings.githubRepo || 'ww7argentina-debug/timcontrol',
                settings.githubToken || ''
              );
            }}
          >
            <ArrowUpCircle size={12} />
            {upgradingAgent ? '升级中...' : '升级被控端'}
          </button>

          <button
            className="btn btn-sm"
            title="强制重新探测线路并重连"
            onClick={() => sessionRef.current?.reconnectNow()}
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {upgradeBanner && (
        <div
          style={{
            padding: '7px 14px',
            background: 'rgba(59, 130, 246, 0.16)',
            borderBottom: '1px solid var(--border)',
            color: '#93c5fd',
            fontSize: 12,
          }}
        >
          {upgradeBanner}
        </div>
      )}

      {/* Desktop View */}
      <div
        ref={viewportRef}
        className="desktop-viewport"
        tabIndex={0}
        style={{ display: tab.activeView === 'desktop' ? 'flex' : 'none' }}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onBlur={() => sessionRef.current?.sendInput({ kind: 'action', action: 'release_all' })}
      >
        <canvas
          ref={canvasRef}
          className="desktop-canvas"
          onMouseMove={handleMouseMove}
          onMouseDown={handleMouseDown}
          onMouseUp={handleMouseUp}
          onWheel={handleWheel}
          onContextMenu={(e) => e.preventDefault()}
        />

        {status !== 'connected' && (
          <div className="status-overlay">
            <div style={{ fontSize: 16, fontWeight: 600 }}>
              {status === 'error' ? '连接失败' : status === 'reconnecting' ? '正在自动重连' : '正在连接远程主机'}
            </div>
            <div style={{ color: 'var(--text-secondary)', maxWidth: 420 }}>{statusDetail}</div>
            <button className="btn btn-primary" onClick={() => sessionRef.current?.reconnectNow()}>
              <RefreshCw size={13} />
              立即重试
            </button>
          </div>
        )}
      </div>

      {/* Admin Terminal View */}
      <RemoteTerminal
        session={sessionRef.current}
        connected={status === 'connected'}
        active={tab.activeView === 'terminal'}
        termId={`term-${tab.tabId}`}
        registerListener={registerTermData}
        registerCloseListener={registerTermClose}
      />

      {/* File Manager View */}
      <FileManager
        session={sessionRef.current}
        connected={status === 'connected'}
        active={tab.activeView === 'files'}
        remoteOS={hostInfo?.os || tab.device.os}
        registerFileListener={registerFileListener}
      />
    </div>
  );
};
