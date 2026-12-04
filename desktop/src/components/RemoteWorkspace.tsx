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
  PanelLeft,
  RefreshCw,
  ShieldAlert,
  Terminal as TerminalIcon,
  Wifi,
} from 'lucide-react';
import { TimControlSession, SessionStatus, TransportKind } from '../lib/connection';
import { WebCodecsH264Decoder } from '../lib/h264Decoder';
import { MacKeymapMode, mapKeyboardCode } from '../lib/keymap';
import { ClipboardPayload, FileResp, FramePacket, H264FramePacket, HostInfo } from '../lib/protocol';
import { AppSettings, OpenTab } from '../types';
import { RemoteTerminal } from './RemoteTerminal';
import { FileManager } from './FileManager';

interface RemoteWorkspaceProps {
  tab: OpenTab;
  visible: boolean;
  isMac: boolean;
  isWindowFullscreen: boolean;
  sidebarHidden: boolean;
  onToggleSidebar: () => void;
  settings: AppSettings;
  onChangeView: (view: 'desktop' | 'terminal' | 'files') => void;
}

type QualityPreset = 'lan-fast' | 'lan-4k' | 'smooth' | 'travel';

const PRESETS: Record<
  QualityPreset,
  { label: string; quality: number; max_fps: number; maxWidth: number; bitrate_kbps: number }
> = {
  'lan-fast': { label: '极速高清 (局域网推荐)', quality: 74, max_fps: 60, maxWidth: 2560, bitrate_kbps: 6000 },
  'lan-4k': { label: '原生 4K 超清', quality: 82, max_fps: 60, maxWidth: 0, bitrate_kbps: 10000 },
  smooth: { label: '电竞流畅 (1080p 60帧)', quality: 66, max_fps: 60, maxWidth: 1920, bitrate_kbps: 3500 },
  travel: { label: '外出省流 (中继)', quality: 48, max_fps: 24, maxWidth: 1600, bitrate_kbps: 1200 },
};

export const RemoteWorkspace: React.FC<RemoteWorkspaceProps> = ({
  tab,
  visible,
  isMac,
  isWindowFullscreen,
  sidebarHidden,
  onToggleSidebar,
  settings,
  onChangeView,
}) => {
  const [status, setStatus] = useState<SessionStatus>('connecting');
  const [statusDetail, setStatusDetail] = useState('正在初始化连接...');
  const [transport, setTransport] = useState<TransportKind | undefined>(undefined);
  const [latency, setLatency] = useState<number | null>(null);
  const [hostInfo, setHostInfo] = useState<HostInfo | null>(null);
  const [displayIdx, setDisplayIdx] = useState(0);
  const [preset, setPreset] = useState<QualityPreset>('lan-fast');
  const [preferH264, setPreferH264] = useState(true);
  const [keymapMode, setKeymapMode] = useState<MacKeymapMode>(settings.macKeymapMode);
  const [domFullscreen, setDomFullscreen] = useState(false);
  const [fpsCount, setFpsCount] = useState(0);
  const [upgradeBanner, setUpgradeBanner] = useState('');
  const [upgradingAgent, setUpgradingAgent] = useState(false);

  const fullscreen = isWindowFullscreen || domFullscreen;
  const userPickedPresetRef = useRef(false);
  const deviceRef = useRef(tab.device);
  deviceRef.current = tab.device;
  const lastClipKeyRef = useRef('');
  const pendingPasteSyncRef = useRef(false);

  const clipPayloadKey = (p: ClipboardPayload): string => {
    if (p.image_base64) {
      const b = p.image_base64;
      return `img:${b.length}:${b.slice(0, 32)}:${b.slice(-32)}`;
    }
    if (p.text) {
      return `txt:${p.text.length}:${p.text.slice(0, 64)}:${p.text.slice(-32)}`;
    }
    return '';
  };

  const syncLocalClipboardToRemote = useCallback(async (force = false): Promise<'none' | 'text' | 'image'> => {
    const sess = sessionRef.current;
    if (!sess) return 'none';
    let payload: ClipboardPayload = {};
    if (window.timcontrol?.readClipboardPayload) {
      payload = await window.timcontrol.readClipboardPayload();
    } else if (window.timcontrol) {
      const txt = await window.timcontrol.readClipboard();
      if (txt) payload = { text: txt };
    } else if (navigator.clipboard) {
      const txt = await navigator.clipboard.readText().catch(() => '');
      if (txt) payload = { text: txt };
    }
    const key = clipPayloadKey(payload);
    if (!key) return 'none';
    if (!force && key === lastClipKeyRef.current) return 'none';
    lastClipKeyRef.current = key;
    sess.sendClipboard(payload);
    return payload.image_base64 ? 'image' : 'text';
  }, []);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const imeInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const paintChainRef = useRef<Promise<void>>(Promise.resolve());
  const h264DecoderRef = useRef<WebCodecsH264Decoder | null>(null);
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

  const paintFrame = useCallback((pkt: FramePacket) => {
    // Decode all dirty strips immediately in parallel off-thread, then draw strictly in arrival order!
    const decodePromise = Promise.all(
      pkt.rects.map(async (r) => {
        const blob = new Blob([r.data as BlobPart], { type: r.codec === 1 ? 'image/png' : 'image/jpeg' });
        const bmp = await createImageBitmap(blob);
        return { rect: r, bmp };
      })
    );
    paintChainRef.current = paintChainRef.current.then(async () => {
      const bitmaps = await decodePromise;
      const canvas = canvasRef.current;
      if (!canvas) {
        for (const { bmp } of bitmaps) bmp.close();
        return;
      }
      if (canvas.width !== pkt.width || canvas.height !== pkt.height) {
        canvas.width = pkt.width;
        canvas.height = pkt.height;
      }
      const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
      if (ctx) {
        for (const { rect, bmp } of bitmaps) {
          ctx.drawImage(bmp, rect.x, rect.y, rect.w, rect.h);
          bmp.close();
        }
      } else {
        for (const { bmp } of bitmaps) bmp.close();
      }
      frameCounterRef.current += 1;
    }).catch(() => {});
  }, []);

  const paintH264Frame = useCallback((pkt: H264FramePacket) => {
    if (!h264DecoderRef.current) {
      h264DecoderRef.current = new WebCodecsH264Decoder((videoFrame) => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const w = videoFrame.displayWidth || pkt.width;
        const h = videoFrame.displayHeight || pkt.height;
        if (canvas.width !== w || canvas.height !== h) {
          canvas.width = w;
          canvas.height = h;
        }
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(videoFrame, 0, 0, w, h);
        }
        frameCounterRef.current += 1;
      });
    }
    h264DecoderRef.current.decode(pkt.width, pkt.height, pkt.keyframe, pkt.data);
  }, []);

  useEffect(() => {
    return () => {
      h264DecoderRef.current?.reset();
      h264DecoderRef.current = null;
    };
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setFpsCount(frameCounterRef.current);
      frameCounterRef.current = 0;
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const onFs = () => setDomFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  useEffect(() => {
    const sess = new TimControlSession(
      {
        device: deviceRef.current,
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
            // Respect the user's manual quality choice (e.g. Native 4K) — never overwrite it on reconnect/maximize!
            if (st === 'connected' && !userPickedPresetRef.current) {
              setPreset(tr === 'Relay' ? 'travel' : 'lan-fast');
            }
          }
        },
        onHostInfo: (info) => setHostInfo(info),
        onFrame: (pkt) => {
          void paintFrame(pkt);
        },
        onH264Frame: (pkt) => {
          paintH264Frame(pkt);
        },
        onClipboard: (payload) => {
          const key = clipPayloadKey(payload);
          if (key) lastClipKeyRef.current = key;
          if (window.timcontrol?.writeClipboardPayload) {
            void window.timcontrol.writeClipboardPayload(payload);
          } else if (window.timcontrol && payload.text) {
            void window.timcontrol.writeClipboard(payload.text);
          } else if (navigator.clipboard && payload.text) {
            void navigator.clipboard.writeText(payload.text).catch(() => {});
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
  }, [tab.tabId, tab.accessSecret, tab.routeMode, settings.relayUrl, settings.relaySecret, paintFrame]);

  // Sync streaming config whenever view, visibility, preset, codec, or display changes
  useEffect(() => {
    if (status !== 'connected' || !sessionRef.current) return;
    const p = PRESETS[preset];
    const shouldPause = !visible || tab.activeView !== 'desktop';
    const canH264 = Boolean(hostInfo?.h264_available) && WebCodecsH264Decoder.isSupported();
    const dispW = hostInfo?.displays?.[displayIdx]?.width || 0;
    let effectiveScale = 1.0;
    if (p.maxWidth > 0 && dispW > p.maxWidth) {
      effectiveScale = Math.max(0.45, Math.min(1.0, p.maxWidth / dispW));
    }
    sessionRef.current.sendConfig({
      display_index: displayIdx,
      quality: p.quality,
      max_fps: p.max_fps,
      scale: effectiveScale,
      pause_video: shouldPause,
      request_keyframe: !shouldPause,
      prefer_h264: preferH264 && canH264,
      bitrate_kbps: p.bitrate_kbps,
    });
  }, [status, visible, tab.activeView, preset, displayIdx, preferH264, hostInfo?.h264_available, hostInfo?.displays]);

  // Auto-sync Mac clipboard (screenshots + text) to Windows on focus and gentle 1s background poll
  useEffect(() => {
    if (!visible || status !== 'connected') return;
    const onFocus = () => {
      void syncLocalClipboardToRemote(false);
    };
    window.addEventListener('focus', onFocus);
    void syncLocalClipboardToRemote(false);
    const timer = window.setInterval(() => {
      if (document.hasFocus()) {
        void syncLocalClipboardToRemote(false);
      }
    }, 1000);
    return () => {
      window.removeEventListener('focus', onFocus);
      clearInterval(timer);
    };
  }, [visible, status, syncLocalClipboardToRemote]);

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
    // Focus hidden Mac IME bridge input so both raw keys and local Chinese IME work seamlessly!
    imeInputRef.current?.focus({ preventScroll: true });
    if (status !== 'connected' || !sessionRef.current) return;
    void syncLocalClipboardToRemote(false);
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

  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (tab.activeView !== 'desktop' || status !== 'connected' || !sessionRef.current) return;
    // Allow local Mac IME composition (Chinese/Japanese) to complete naturally without leaking pinyin keys!
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229 || e.key === 'Process') {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const mappedCode = mapKeyboardCode(e.code, isMac, keymapMode);
    const mods = {
      ctrl: e.ctrlKey,
      alt: e.altKey,
      shift: e.shiftKey,
      meta: e.metaKey,
    };

    // On Cmd+V / Ctrl+V: ensure the latest Mac screenshot/text is synced to Windows right before pasting!
    if (e.code === 'KeyV' && (e.metaKey || e.ctrlKey) && !e.repeat) {
      const sess = sessionRef.current;
      pendingPasteSyncRef.current = true;
      void syncLocalClipboardToRemote(false).then((pushed) => {
        const delayMs = pushed === 'image' ? 110 : pushed === 'text' ? 35 : 0;
        const sendPaste = () => {
          pendingPasteSyncRef.current = false;
          sess?.sendInput({ kind: 'key_down', code: mappedCode, key: e.key, modifiers: mods });
        };
        if (delayMs > 0) {
          window.setTimeout(sendPaste, delayMs);
        } else {
          sendPaste();
        }
      });
      return;
    }

    sessionRef.current.sendInput({
      kind: 'key_down',
      code: mappedCode,
      key: e.key,
      modifiers: mods,
    });
  };

  const handleKeyUp = (e: React.KeyboardEvent<HTMLElement>) => {
    if (tab.activeView !== 'desktop' || status !== 'connected' || !sessionRef.current) return;
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229 || e.key === 'Process') {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const mappedCode = mapKeyboardCode(e.code, isMac, keymapMode);
    const mods = {
      ctrl: e.ctrlKey,
      alt: e.altKey,
      shift: e.shiftKey,
      meta: e.metaKey,
    };
    if (e.code === 'KeyV' && pendingPasteSyncRef.current) {
      const sess = sessionRef.current;
      window.setTimeout(() => {
        sess?.sendInput({ kind: 'key_up', code: mappedCode, key: e.key, modifiers: mods });
      }, 140);
      return;
    }
    sessionRef.current.sendInput({
      kind: 'key_up',
      code: mappedCode,
      key: e.key,
      modifiers: mods,
    });
  };

  const handlePushClipboard = async () => {
    const kind = await syncLocalClipboardToRemote(true);
    if (kind !== 'none') {
      setUpgradeBanner(kind === 'image' ? '已将 Mac 剪贴板截图同步到远程电脑，按 ⌘V / Ctrl+V 即可粘贴！' : '已将 Mac 剪贴板文字同步到远程电脑');
      window.setTimeout(() => setUpgradeBanner(''), 3000);
    }
  };

  const toggleFullscreen = () => {
    // Prefer native Electron BrowserWindow fullscreen on macOS/Windows:
    // avoids HTML5 element.requestFullscreen() bugs where macOS hiddenInset overlays block top-right buttons & <select> menus!
    if (window.timcontrol?.toggleFullscreen) {
      void window.timcontrol.toggleFullscreen();
      return;
    }
    if (!document.fullscreenElement) {
      void rootRef.current?.requestFullscreen().catch(() => {});
    } else {
      void document.exitFullscreen().catch(() => {});
    }
  };

  const isWinlogon = hostInfo?.desktop_status?.toLowerCase().includes('winlogon');

  return (
    <div
      ref={rootRef}
      className="workspace-root"
      style={{ display: visible ? 'flex' : 'none' }}
    >
      <div className="session-toolbar no-drag">
        <div className="toolbar-group no-drag">
          <button
            className={`btn btn-sm ${sidebarHidden ? 'btn-primary' : ''}`}
            title={sidebarHidden ? '展开左侧设备列表' : '收起左侧设备列表（更大画面）'}
            onClick={onToggleSidebar}
          >
            <PanelLeft size={13} />
          </button>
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
            <span className={`badge ${transport === 'Relay' ? 'badge-blue' : 'badge-green'}`}>
              {transport === 'LAN' ? <Wifi size={11} /> : <Globe size={11} />}
              {transport === 'LAN'
                ? 'LAN 直连'
                : transport === 'IPv6'
                ? 'IPv6 直连'
                : transport === 'P2P'
                ? 'P2P 直连'
                : 'VPS 中继'}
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

        <div className="toolbar-group no-drag">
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
                className="select-sm no-drag"
                value={preset}
                onChange={(e) => {
                  userPickedPresetRef.current = true;
                  setPreset(e.target.value as QualityPreset);
                }}
                title="画质与帧率策略"
              >
                {Object.entries(PRESETS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v.label}
                  </option>
                ))}
              </select>

              {hostInfo?.h264_available && WebCodecsH264Decoder.isSupported() && (
                <button
                  className={`btn btn-sm ${preferH264 ? 'btn-primary' : ''}`}
                  title={`切换视频编码：H.264 硬解 (${hostInfo.h264_encoder}) 省流流畅 vs 脏矩形分块高清`}
                  onClick={() => setPreferH264((v) => !v)}
                >
                  {preferH264 ? 'H.264 硬解' : '分块高清'}
                </button>
              )}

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
        {/* Invisible Mac Local IME bridge: lets Mac Chinese/Japanese IME commit text directly to Windows/Ubuntu */}
        <input
          ref={imeInputRef}
          type="text"
          aria-label="Remote IME input bridge"
          style={{
            position: 'absolute',
            left: -9999,
            top: 0,
            width: 1,
            height: 1,
            opacity: 0,
            pointerEvents: 'none',
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(e) => {
            composingRef.current = false;
            const text = e.data || e.currentTarget.value;
            e.currentTarget.value = '';
            if (text && status === 'connected' && sessionRef.current) {
              sessionRef.current.sendInput({ kind: 'text_commit', text });
            }
          }}
          onChange={(e) => {
            if (!composingRef.current) {
              e.currentTarget.value = '';
            }
          }}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onBlur={() => sessionRef.current?.sendInput({ kind: 'action', action: 'release_all' })}
        />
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
