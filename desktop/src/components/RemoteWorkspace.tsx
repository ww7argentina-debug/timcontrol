import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUpCircle,
  CheckCircle2,
  ClipboardCopy,
  FolderOpen,
  Globe,
  Lock,
  Maximize2,
  Minimize2,
  Monitor,
  PanelLeft,
  Pin,
  PinOff,
  RefreshCw,
  ShieldAlert,
  Terminal as TerminalIcon,
  Upload,
  Wifi,
  X,
} from 'lucide-react';
import { TimControlSession, SessionStatus, TransportKind } from '../lib/connection';
import { WebCodecsH264Decoder } from '../lib/h264Decoder';
import { MacKeymapMode, mapKeyboardCode } from '../lib/keymap';
import {
  bytesToBase64,
  ClipboardPayload,
  ControlResp,
  FileResp,
  FramePacket,
  H264FramePacket,
  HostInfo,
} from '../lib/protocol';
import { AppSettings, OpenTab } from '../types';
import { RemoteTerminal } from './RemoteTerminal';
import { FileManager } from './FileManager';

interface RemoteWorkspaceProps {
  tab: OpenTab;
  visible: boolean;
  isMac: boolean;
  isWindowFullscreen: boolean;
  fullscreenBarPinned: boolean;
  onToggleFullscreenPin: () => void;
  sidebarHidden: boolean;
  onToggleSidebar: () => void;
  settings: AppSettings;
  onChangeView: (view: 'desktop' | 'terminal' | 'files') => void;
  onConnectionChange?: (
    deviceId: string,
    connected: boolean,
    rotateFn: ((newSecret: string) => Promise<{ ok: boolean; message?: string; error?: string }>) | null
  ) => void;
}

type QualityPreset = 'lan-fast' | 'lan-4k' | 'smooth' | 'travel';

const PRESETS: Record<
  QualityPreset,
  { label: string; quality: number; max_fps: number; maxWidth: number; bitrate_kbps: number }
> = {
  'lan-fast': { label: '极速 2K', quality: 74, max_fps: 60, maxWidth: 2560, bitrate_kbps: 6000 },
  'lan-4k': { label: '原生 4K', quality: 82, max_fps: 60, maxWidth: 0, bitrate_kbps: 10000 },
  smooth: { label: '流畅 1080p', quality: 66, max_fps: 60, maxWidth: 1920, bitrate_kbps: 3500 },
  travel: { label: '省流中继', quality: 48, max_fps: 24, maxWidth: 1600, bitrate_kbps: 1200 },
};

export const RemoteWorkspace: React.FC<RemoteWorkspaceProps> = ({
  tab,
  visible,
  isMac,
  isWindowFullscreen,
  fullscreenBarPinned,
  onToggleFullscreenPin,
  sidebarHidden,
  onToggleSidebar,
  settings,
  onChangeView,
  onConnectionChange,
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
  const [upgradingAgent, setUpgradingAgent] = useState(false);
  const [showUpgradeConfirm, setShowUpgradeConfirm] = useState(false);
  const [fsHover, setFsHover] = useState(false);
  const [fsFocusWithin, setFsFocusWithin] = useState(false);
  const [dragOverDesktop, setDragOverDesktop] = useState(false);
  const [dropToast, setDropToast] = useState<{
    kind: 'uploading' | 'done' | 'error';
    title: string;
    detail?: string;
    pct?: number;
  } | null>(null);

  const fullscreen = isWindowFullscreen || domFullscreen;
  const isFloatingFs = fullscreen && tab.activeView === 'desktop';
  const userPickedPresetRef = useRef(false);
  const deviceRef = useRef(tab.device);
  deviceRef.current = tab.device;
  const accessSecretRef = useRef(tab.accessSecret);
  const lastClipKeyRef = useRef('');
  const pendingPasteSyncRef = useRef(false);
  const fsHideTimerRef = useRef<number | null>(null);
  const dragDepthRef = useRef(0);
  const remoteDesktopDirRef = useRef('');
  const dropReqSeqRef = useRef(0);
  const dropToastTimerRef = useRef<number | null>(null);
  const pendingControlRef = useRef<Map<string, (resp: ControlResp) => void>>(new Map());
  const pendingDropFileRef = useRef<Map<string, (resp: FileResp) => void>>(new Map());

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
        accessSecret: accessSecretRef.current,
        relayUrl: settings.relayUrl,
        relaySecret: settings.relaySecret,
        routeMode: tab.routeMode,
      },
      {
        onStatus: (st, detail, tr) => {
          setStatus(st);
          if (detail) setStatusDetail(detail);
          if (st !== 'connected') {
            remoteDesktopDirRef.current = '';
          }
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
          if (resp.req_id && resp.req_id.startsWith('drop-')) {
            const cb = pendingDropFileRef.current.get(resp.req_id);
            if (cb) {
              pendingDropFileRef.current.delete(resp.req_id);
              cb(resp);
            }
            return;
          }
          fileListenersRef.current.forEach((fn) => fn(resp));
        },
        onControlResp: (resp) => {
          const pending = pendingControlRef.current.get(resp.req_id);
          if (pending) {
            pendingControlRef.current.delete(resp.req_id);
            pending(resp);
            return;
          }
          if (resp.op === 'upgrade') {
            setUpgradingAgent(false);
            if (resp.ok) {
              showTimedDropToast(
                {
                  kind: 'done',
                  title: resp.restarting ? '远程升级成功，被控端正在自动重启...' : '被控端已是最新版本',
                  detail: resp.message || (resp.version ? `版本 v${resp.version}` : undefined),
                },
                6500
              );
            } else {
              showTimedDropToast(
                {
                  kind: 'error',
                  title: '远程升级被控端失败',
                  detail: resp.error || '未知错误',
                },
                7000
              );
            }
          }
        },
        onLatency: (ms) => setLatency(ms),
      }
    );
    sessionRef.current = sess;
    void sess.connect();

    return () => {
      pendingControlRef.current.clear();
      pendingDropFileRef.current.clear();
      remoteDesktopDirRef.current = '';
      sess.disconnect();
      sessionRef.current = null;
    };
  }, [tab.tabId, tab.routeMode, settings.relayUrl, settings.relaySecret, paintFrame]);

  // Keep session access secret in sync without tearing down an active live session (e.g. after remote rotate_secret!)
  useEffect(() => {
    const prev = accessSecretRef.current;
    accessSecretRef.current = tab.accessSecret;
    if (prev !== tab.accessSecret && sessionRef.current) {
      sessionRef.current.updateAccessSecret(tab.accessSecret);
      if (status !== 'connected') {
        sessionRef.current.reconnectNow();
      }
    }
  }, [tab.accessSecret, status]);

  const rotateRemoteSecret = useCallback(
    (newSecret: string): Promise<{ ok: boolean; message?: string; error?: string }> => {
      const sess = sessionRef.current;
      if (!sess) {
        return Promise.resolve({ ok: false, error: '当前未连接到远程主机' });
      }
      const reqId = `rot-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      return new Promise((resolve) => {
        const timer = window.setTimeout(() => {
          pendingControlRef.current.delete(reqId);
          resolve({ ok: false, error: '等待远程主机响应超时，请稍后重试' });
        }, 10000);
        pendingControlRef.current.set(reqId, (resp) => {
          clearTimeout(timer);
          resolve({ ok: resp.ok, message: resp.message, error: resp.error });
        });
        sess.requestRotateSecret(reqId, newSecret);
      });
    },
    []
  );

  useEffect(() => {
    const devId = deviceRef.current.id;
    if (status === 'connected') {
      onConnectionChange?.(devId, true, rotateRemoteSecret);
    } else {
      onConnectionChange?.(devId, false, null);
    }
    return () => {
      onConnectionChange?.(devId, false, null);
    };
  }, [status, onConnectionChange, rotateRemoteSecret]);

  useEffect(() => {
    setKeymapMode(settings.macKeymapMode);
  }, [settings.macKeymapMode]);

  useEffect(() => {
    if (!isFloatingFs) {
      setFsHover(false);
      setFsFocusWithin(false);
    }
  }, [isFloatingFs]);

  useEffect(() => {
    return () => {
      if (fsHideTimerRef.current) clearTimeout(fsHideTimerRef.current);
      if (dropToastTimerRef.current) clearTimeout(dropToastTimerRef.current);
    };
  }, []);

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

  const refocusDesktop = () => {
    if (tab.activeView === 'desktop') {
      window.setTimeout(() => {
        imeInputRef.current?.focus({ preventScroll: true });
      }, 20);
    }
  };

  const handlePushClipboard = async () => {
    const kind = await syncLocalClipboardToRemote(true);
    refocusDesktop();
    if (kind === 'image') {
      showTimedDropToast(
        {
          kind: 'done',
          title: '已同步 Mac 截图到远程剪贴板',
          detail: '在远程桌面按 ⌘V / Ctrl+V 即可直接粘贴图片',
        },
        3200
      );
    } else if (kind === 'text') {
      showTimedDropToast(
        {
          kind: 'done',
          title: '已同步 Mac 文字到远程剪贴板',
          detail: '按 ⌘V / Ctrl+V 即可粘贴',
        },
        2600
      );
    } else {
      showTimedDropToast(
        {
          kind: 'error',
          title: 'Mac 剪贴板当前为空',
          detail: '请先在 Mac 复制文字或截图后再同步',
        },
        2600
      );
    }
  };

  const handleConfirmUpgrade = () => {
    setShowUpgradeConfirm(false);
    if (!sessionRef.current) return;
    setUpgradingAgent(true);
    showTimedDropToast(
      {
        kind: 'uploading',
        title: `正在远程升级「${tab.device.name}」被控端...`,
        detail: '正在从 GitHub Releases 拉取最新版并替换系统服务',
      },
      0
    );
    sessionRef.current.requestAgentUpgrade(
      settings.githubRepo || 'ww7argentina-debug/timcontrol',
      settings.githubToken || ''
    );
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

  const showFsBar = () => {
    if (fsHideTimerRef.current) {
      clearTimeout(fsHideTimerRef.current);
      fsHideTimerRef.current = null;
    }
    setFsHover(true);
  };

  const scheduleHideFsBar = () => {
    if (fsHideTimerRef.current) clearTimeout(fsHideTimerRef.current);
    fsHideTimerRef.current = window.setTimeout(() => {
      setFsHover(false);
      fsHideTimerRef.current = null;
    }, 360);
  };

  const showTimedDropToast = (
    toast: { kind: 'uploading' | 'done' | 'error'; title: string; detail?: string; pct?: number },
    autoHideMs = 0
  ) => {
    if (dropToastTimerRef.current) {
      clearTimeout(dropToastTimerRef.current);
      dropToastTimerRef.current = null;
    }
    setDropToast(toast);
    if (autoHideMs > 0) {
      dropToastTimerRef.current = window.setTimeout(() => {
        setDropToast(null);
        dropToastTimerRef.current = null;
      }, autoHideMs);
    }
  };

  const sendDropFileReq = (req: Record<string, unknown>): Promise<FileResp> => {
    const sess = sessionRef.current;
    if (!sess) {
      return Promise.resolve({ req_id: '', op: String(req.op || ''), ok: false, error: '连接已断开' });
    }
    const reqId = `drop-${Date.now()}-${++dropReqSeqRef.current}`;
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        pendingDropFileRef.current.delete(reqId);
        resolve({ req_id: reqId, op: String(req.op || ''), ok: false, error: '文件传输超时' });
      }, 30000);
      pendingDropFileRef.current.set(reqId, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
      sess.sendFileReq({ ...req, req_id: reqId });
    });
  };

  const resolveRemoteDesktopDir = async (): Promise<string> => {
    if (remoteDesktopDirRef.current) return remoteDesktopDirRef.current;
    const resp = await sendDropFileReq({ op: 'desktop_dir' });
    if (resp.ok && resp.path) {
      remoteDesktopDirRef.current = resp.path;
      return resp.path;
    }
    const remoteOS = (hostInfo?.os || tab.device.os || '').toLowerCase();
    return remoteOS === 'windows' ? 'C:\\Users\\Public\\Desktop' : '/tmp';
  };

  const hasDraggedFiles = (e: React.DragEvent): boolean => {
    const types = Array.from(e.dataTransfer?.types || []);
    return types.includes('Files');
  };

  const handleDesktopDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (status !== 'connected' || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setDragOverDesktop(true);
  };

  const handleDesktopDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (status !== 'connected' || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleDesktopDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragOverDesktop(false);
    }
  };

  const handleDesktopDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setDragOverDesktop(false);
    if (status !== 'connected' || !sessionRef.current) return;

    const files: File[] = [];
    let skippedDirs = 0;
    const items = e.dataTransfer?.items;
    if (items && items.length > 0) {
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.kind !== 'file') continue;
        const entry = (it as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean } | null }).webkitGetAsEntry?.();
        if (entry?.isDirectory) {
          skippedDirs += 1;
          continue;
        }
        const f = it.getAsFile();
        if (f) files.push(f);
      }
    } else if (e.dataTransfer?.files) {
      files.push(...Array.from(e.dataTransfer.files));
    }

    if (files.length === 0) {
      if (skippedDirs > 0) {
        showTimedDropToast(
          {
            kind: 'error',
            title: '暂不支持直接拖拽文件夹到桌面',
            detail: '请拖入单个或多个文件，或切换到顶部「全盘文件」管理目录',
          },
          4500
        );
      }
      return;
    }

    try {
      showTimedDropToast({ kind: 'uploading', title: '正在定位远程桌面目录...', pct: 0 });
      const desktopDir = await resolveRemoteDesktopDir();
      const isWin = (hostInfo?.os || tab.device.os) === 'windows' || desktopDir.includes('\\');
      const sep = isWin ? '\\' : '/';
      const chunkSize = 256 * 1024;
      let uploaded = 0;

      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        const destPath = desktopDir.endsWith(sep) ? desktopDir + file.name : desktopDir + sep + file.name;
        const tid = `drop-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

        showTimedDropToast({
          kind: 'uploading',
          title: `正在发送到远程桌面 (${i + 1}/${files.length})`,
          detail: file.name,
          pct: 0,
        });

        const startResp = await sendDropFileReq({ op: 'upload_start', path: destPath, transfer_id: tid });
        if (!startResp.ok) {
          throw new Error(startResp.error || `无法创建远程文件 ${file.name}`);
        }

        const totalBytes = Math.max(1, file.size);
        for (let off = 0; off < file.size; off += chunkSize) {
          const slice = file.slice(off, Math.min(file.size, off + chunkSize));
          const buf = new Uint8Array(await slice.arrayBuffer());
          const chunkResp = await sendDropFileReq({
            op: 'upload_chunk',
            transfer_id: tid,
            data: bytesToBase64(buf),
          });
          if (!chunkResp.ok) {
            throw new Error(chunkResp.error || `上传分块失败: ${file.name}`);
          }
          const pct = Math.min(100, Math.round((Math.min(file.size, off + buf.byteLength) / totalBytes) * 100));
          showTimedDropToast({
            kind: 'uploading',
            title: `正在发送到远程桌面 (${i + 1}/${files.length}) · ${pct}%`,
            detail: file.name,
            pct,
          });
        }

        const endResp = await sendDropFileReq({ op: 'upload_end', transfer_id: tid });
        if (!endResp.ok) {
          throw new Error(endResp.error || `完成写入失败: ${file.name}`);
        }
        uploaded += 1;
      }

      const summary =
        uploaded === 1
          ? `已发送「${files[0].name}」到远程桌面`
          : `已发送 ${uploaded} 个文件到远程桌面`;
      const extra = skippedDirs > 0 ? `（已跳过 ${skippedDirs} 个文件夹）` : '';
      showTimedDropToast(
        {
          kind: 'done',
          title: summary + extra,
          detail: desktopDir,
          pct: 100,
        },
        4800
      );
    } catch (err) {
      showTimedDropToast(
        {
          kind: 'error',
          title: '拖拽发送文件失败',
          detail: err instanceof Error ? err.message : String(err),
        },
        6000
      );
    }
  };

  const isWinlogon = hostInfo?.desktop_status?.toLowerCase().includes('winlogon');
  const fsBarOpen = !isFloatingFs || fullscreenBarPinned || fsHover || fsFocusWithin;
  const transportShort =
    transport === 'LAN'
      ? 'LAN'
      : transport === 'IPv6'
      ? 'IPv6'
      : transport === 'P2P'
      ? 'P2P'
      : '中继';

  return (
    <div
      ref={rootRef}
      className={`workspace-root ${isFloatingFs ? 'floating-fs-active' : ''}`}
      style={{ display: visible ? 'flex' : 'none' }}
    >
      {isFloatingFs && (
        <>
          <div
            className="fs-top-hotspot"
            onMouseEnter={showFsBar}
            onMouseMove={showFsBar}
          />
          <button
            type="button"
            className={`fs-notch-hint ${fsBarOpen ? 'hidden' : ''}`}
            onMouseEnter={showFsBar}
            onClick={showFsBar}
            title="悬停或点击顶部展开控制栏"
            aria-label="展开全屏控制栏"
          />
        </>
      )}

      <div
        className={`session-toolbar no-drag ${isFloatingFs ? (fsBarOpen ? 'floating-fs open' : 'floating-fs collapsed') : ''}`}
        onMouseEnter={isFloatingFs ? showFsBar : undefined}
        onMouseLeave={isFloatingFs ? scheduleHideFsBar : undefined}
        onFocus={isFloatingFs ? () => setFsFocusWithin(true) : undefined}
        onBlur={
          isFloatingFs
            ? (e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setFsFocusWithin(false);
                }
              }
            : undefined
        }
      >
        <div className="toolbar-group no-drag">
          <button
            className={`btn btn-sm btn-toolbar-icon ${sidebarHidden ? 'btn-primary' : ''}`}
            title={sidebarHidden ? '展开左侧设备列表' : '收起左侧设备列表（更大画面）'}
            onClick={onToggleSidebar}
          >
            <PanelLeft size={13} />
          </button>
          {isFloatingFs && (
            <span className="badge badge-muted" style={{ fontWeight: 600 }}>
              <Monitor size={11} />
              {tab.device.name}
            </span>
          )}
          <div className="seg-control">
            <button
              className={`seg-btn ${tab.activeView === 'desktop' ? 'active' : ''}`}
              title="远程桌面"
              onClick={() => onChangeView('desktop')}
            >
              <Monitor size={12} />
              桌面
            </button>
            <button
              className={`seg-btn ${tab.activeView === 'terminal' ? 'active' : ''}`}
              title="管理员终端 (SYSTEM / root)"
              onClick={() => onChangeView('terminal')}
            >
              <TerminalIcon size={12} />
              终端
            </button>
            <button
              className={`seg-btn ${tab.activeView === 'files' ? 'active' : ''}`}
              title="全盘文件管理器"
              onClick={() => onChangeView('files')}
            >
              <FolderOpen size={12} />
              文件
            </button>
          </div>

          {transport && (
            <span
              className={`badge ${transport === 'Relay' ? 'badge-blue' : 'badge-green'}`}
              title={`${transport === 'LAN' ? '局域网直连' : transport === 'IPv6' ? '公网 IPv6 直连' : transport === 'P2P' ? 'P2P 打洞直连' : '海外 VPS 加密中继'}${latency !== null ? ` · 往返延迟 ${latency}ms` : ''}${tab.activeView === 'desktop' && status === 'connected' ? ` · 实时帧率 ${fpsCount} FPS` : ''}`}
            >
              {transport === 'LAN' ? <Wifi size={11} /> : <Globe size={11} />}
              {transportShort}
              {latency !== null ? ` ${latency}ms` : ''}
              {tab.activeView === 'desktop' && status === 'connected' ? ` · ${fpsCount}fps` : ''}
            </span>
          )}

          {hostInfo && (
            <span
              className={`badge ${hostInfo.privileged ? 'badge-purple' : 'badge-amber'}`}
              title={`被控端权限：${hostInfo.privilege_label}（Agent v${hostInfo.agent_version}）`}
            >
              {hostInfo.privilege_label}
            </span>
          )}

          {isWinlogon && (
            <span className="badge badge-amber" title="当前处于 Windows 安全桌面（UAC/锁屏）">
              <ShieldAlert size={11} />
              安全桌面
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
                  onChange={(e) => {
                    setDisplayIdx(Number(e.target.value));
                    e.currentTarget.blur();
                    refocusDesktop();
                  }}
                  title="切换显示器"
                >
                  {hostInfo.displays.map((d) => (
                    <option key={d.index} value={d.index}>
                      屏{d.index + 1} ({d.width}×{d.height})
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
                  e.currentTarget.blur();
                  refocusDesktop();
                }}
                title="画质与帧率策略（局域网推荐极速 2K 或原生 4K）"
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
                  title={`切换视频编码：H.264 硬解 (${hostInfo.h264_encoder}) vs 脏矩形分块高清`}
                  onClick={() => {
                    setPreferH264((v) => !v);
                    refocusDesktop();
                  }}
                >
                  {preferH264 ? 'H.264' : '分块'}
                </button>
              )}

              <button
                className={`btn btn-sm ${keymapMode === 'cmd-to-ctrl' ? 'btn-primary' : ''}`}
                title="切换 Mac Command 键映射到 Ctrl（复制粘贴更顺手）还是 Win/Super"
                onClick={() => {
                  const next = keymapMode === 'cmd-to-ctrl' ? 'raw' : 'cmd-to-ctrl';
                  setKeymapMode(next);
                  refocusDesktop();
                  showTimedDropToast(
                    {
                      kind: 'done',
                      title: next === 'cmd-to-ctrl' ? '键位模式：⌘ → Ctrl' : '键位模式：⌘ → Win（原样映射）',
                    },
                    1800
                  );
                }}
              >
                {keymapMode === 'cmd-to-ctrl' ? '⌘→Ctrl' : '⌘→Win'}
              </button>

              <span className="toolbar-sep" />

              <button
                className="btn btn-sm"
                title="发送系统级 Ctrl+Alt+Del（由 Windows LocalSystem 服务直接下发 SAS）"
                disabled={status !== 'connected'}
                onClick={() => {
                  sessionRef.current?.sendInput({ kind: 'action', action: 'ctrl_alt_del' });
                  refocusDesktop();
                  showTimedDropToast({ kind: 'done', title: '已发送系统级 Ctrl+Alt+Del' }, 2000);
                }}
              >
                Ctrl+Alt+Del
              </button>

              <button
                className="btn btn-sm btn-toolbar-icon"
                title="立即锁定远程电脑屏幕"
                disabled={status !== 'connected'}
                onClick={() => {
                  sessionRef.current?.sendInput({ kind: 'action', action: 'lock_screen' });
                  showTimedDropToast({ kind: 'done', title: '已发送锁定远程屏幕指令' }, 2200);
                }}
              >
                <Lock size={12} />
              </button>

              <button
                className="btn btn-sm btn-toolbar-icon"
                title="立即把 Mac 剪贴板（文字或截图）同步到远程电脑"
                disabled={status !== 'connected'}
                onClick={() => void handlePushClipboard()}
              >
                <ClipboardCopy size={12} />
              </button>

              <span className="toolbar-sep" />

              {fullscreen && (
                <button
                  className={`btn btn-sm btn-toolbar-icon ${fullscreenBarPinned ? 'btn-primary' : ''}`}
                  onClick={onToggleFullscreenPin}
                  title={fullscreenBarPinned ? '取消固定顶部工具栏（自动收起享受沉浸全屏）' : '固定顶部工具栏'}
                >
                  {fullscreenBarPinned ? <PinOff size={12} /> : <Pin size={12} />}
                </button>
              )}

              <button
                className="btn btn-sm btn-toolbar-icon"
                onClick={toggleFullscreen}
                title={fullscreen ? '退出全屏' : '切换沉浸全屏'}
              >
                {fullscreen ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
              </button>
            </>
          )}

          <button
            className="btn btn-sm"
            title={`远程一键升级这台被控机（当前 Agent v${hostInfo?.agent_version || '未知'}）`}
            disabled={status !== 'connected' || upgradingAgent}
            onClick={() => setShowUpgradeConfirm(true)}
          >
            <ArrowUpCircle size={12} className={upgradingAgent ? 'spin' : ''} />
            {upgradingAgent ? '升级中' : '升级'}
          </button>

          <button
            className="btn btn-sm btn-toolbar-icon"
            title="强制重新探测最佳线路并重连"
            onClick={() => {
              sessionRef.current?.reconnectNow();
              showTimedDropToast({ kind: 'uploading', title: '正在重新探测线路并重连...' }, 2500);
            }}
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {showUpgradeConfirm && (
        <div className="modal-backdrop" onClick={() => setShowUpgradeConfirm(false)}>
          <div className="modal-card" style={{ width: 410 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-title" style={{ marginBottom: 10 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                <span className="settings-nav-icon green">
                  <ArrowUpCircle size={14} />
                </span>
                <span>远程升级被控端</span>
              </div>
              <button className="btn btn-icon" onClick={() => setShowUpgradeConfirm(false)}>
                <X size={14} />
              </button>
            </div>
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
              确定从 GitHub（<code style={{ color: '#93c5fd' }}>{settings.githubRepo || 'ww7argentina-debug/timcontrol'}</code>）远程升级主机 <strong style={{ color: 'var(--text-primary)' }}>{tab.device.name}</strong> 的被控端服务吗？
              {hostInfo?.agent_version && (
                <div style={{ marginTop: 6, fontSize: 12, color: 'var(--text-muted)' }}>
                  当前被控端版本：v{hostInfo.agent_version} · 升级完成后服务将自动重启并在数秒内无缝重连。
                </div>
              )}
            </div>
            <div className="modal-footer">
              <button className="btn" onClick={() => setShowUpgradeConfirm(false)}>取消</button>
              <button className="btn btn-primary" onClick={handleConfirmUpgrade}>
                <ArrowUpCircle size={13} />
                立即远程升级
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Desktop View */}
      <div
        ref={viewportRef}
        className={`desktop-viewport ${dragOverDesktop ? 'drag-over-desktop' : ''}`}
        tabIndex={0}
        style={{ display: tab.activeView === 'desktop' ? 'flex' : 'none' }}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onBlur={() => sessionRef.current?.sendInput({ kind: 'action', action: 'release_all' })}
        onDragEnter={handleDesktopDragEnter}
        onDragOver={handleDesktopDragOver}
        onDragLeave={handleDesktopDragLeave}
        onDrop={(e) => void handleDesktopDrop(e)}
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

        {dragOverDesktop && status === 'connected' && (
          <div className="desktop-drop-overlay">
            <div className="desktop-drop-card">
              <div className="desktop-drop-icon">
                <Upload size={26} />
              </div>
              <div className="desktop-drop-title">松手即可加密发送到远程桌面</div>
              <div className="desktop-drop-sub">
                文件将通过 E2EE 加密通道直传至「{tab.device.name}」的桌面目录
              </div>
            </div>
          </div>
        )}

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

      {dropToast && (
        <div className={`drop-toast ${dropToast.kind}`}>
          <div className="drop-toast-row">
            {dropToast.kind === 'uploading' ? (
              <RefreshCw size={14} className="spin" color="#60a5fa" />
            ) : dropToast.kind === 'done' ? (
              <CheckCircle2 size={14} color="#34d399" />
            ) : (
              <ShieldAlert size={14} color="#f87171" />
            )}
            <div className="drop-toast-text">
              <div className="drop-toast-title">{dropToast.title}</div>
              {dropToast.detail && <div className="drop-toast-detail">{dropToast.detail}</div>}
            </div>
          </div>
          {dropToast.kind === 'uploading' && typeof dropToast.pct === 'number' && (
            <div className="drop-toast-bar">
              <div className="drop-toast-bar-fill" style={{ width: `${dropToast.pct}%` }} />
            </div>
          )}
        </div>
      )}
    </div>
  );
};
