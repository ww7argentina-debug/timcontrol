import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ClipboardCopy,
  FolderOpen,
  Globe,
  Lock,
  Maximize2,
  Minimize2,
  Minus,
  Monitor,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Terminal as TerminalIcon,
  Upload,
  Wifi,
  X,
  ZoomIn,
} from 'lucide-react';
import { TimControlSession, SessionStatus, TransportKind } from '../lib/connection';
import { sanitizeRemoteFileName, streamUploadFile, supportsBinaryUpload } from '../lib/fileUpload';
import { isVersionOlder, normalizeVersion } from '../lib/version';
import { WebCodecsH264Decoder } from '../lib/h264Decoder';
import { MacKeymapMode, mapKeyboardCode } from '../lib/keymap';
import {
  ClipboardPayload,
  ControlResp,
  FileChunkAck,
  FileResp,
  FramePacket,
  H264FramePacket,
  HostInfo,
} from '../lib/protocol';
import { AppSettings, OpenTab } from '../types';
import { RemoteTerminal } from './RemoteTerminal';
import { FileManager } from './FileManager';
import { SettingsTab } from './Modals';

interface RemoteWorkspaceProps {
  tab: OpenTab;
  visible: boolean;
  isMac: boolean;
  isWindowFullscreen: boolean;
  fullscreenBarPinned: boolean;
  onToggleFullscreenPin: () => void;
  sidebarHidden: boolean;
  onToggleSidebar: () => void;
  appVersion: string;
  latestReleaseVersion: string;
  onLatestVersionFound?: (ver: string) => void;
  onAgentVersionChange?: (deviceId: string, version: string) => void;
  onOpenSettings?: (tab: SettingsTab) => void;
  settings: AppSettings;
  onChangeView: (view: 'desktop' | 'terminal' | 'files') => void;
  onConnectionChange?: (
    deviceId: string,
    connected: boolean,
    rotateFn: ((newSecret: string) => Promise<{ ok: boolean; message?: string; error?: string }>) | null
  ) => void;
}

type QualityPreset = 'lan-fast' | 'lan-4k' | 'smooth' | 'travel';
type ZoomMode = 'fit' | 'actual' | 'custom';
const ZOOM_PRESETS = [1.25, 1.5, 2.0, 2.5];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '计算中';
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(0)} KB/s`;
  return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
}

function formatETA(remainingBytes: number, bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 1024 || remainingBytes <= 0) return '计算中...';
  const secs = Math.max(1, Math.round(remainingBytes / bytesPerSec));
  if (secs < 60) return `剩余 ${secs}秒`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  if (mins < 60) return `剩余 ${mins}分${String(rem).padStart(2, '0')}秒`;
  const hrs = Math.floor(mins / 60);
  return `剩余 ${hrs}小时${mins % 60}分`;
}

function folderBaseName(dirPath: string): string {
  const trimmed = dirPath.replace(/[\\/]+$/, '');
  const idx = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
  return idx >= 0 ? trimmed.slice(idx + 1) || trimmed : trimmed;
}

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
  appVersion,
  latestReleaseVersion,
  onLatestVersionFound,
  onAgentVersionChange,
  onOpenSettings,
  settings,
  onChangeView,
  onConnectionChange,
}) => {
  const [status, setStatus] = useState<SessionStatus>('connecting');
  const [statusDetail, setStatusDetail] = useState('正在初始化连接...');
  const [transport, setTransport] = useState<TransportKind | undefined>(undefined);
  const [latency, setLatency] = useState<number | null>(null);
  const [rawLatency, setRawLatency] = useState<number | null>(null);
  const [hostInfo, setHostInfo] = useState<HostInfo | null>(null);
  const [displayIdx, setDisplayIdx] = useState(0);
  const [preset, setPreset] = useState<QualityPreset>('lan-fast');
  const [preferH264, setPreferH264] = useState(true);
  const [keymapMode, setKeymapMode] = useState<MacKeymapMode>(settings.macKeymapMode);
  const [domFullscreen, setDomFullscreen] = useState(false);
  const [fpsCount, setFpsCount] = useState(0);
  const [probingPing, setProbingPing] = useState(false);
  const [upgradingAgent, setUpgradingAgent] = useState(false);
  const [showUpgradeConfirm, setShowUpgradeConfirm] = useState(false);
  const [checkingLatestRelease, setCheckingLatestRelease] = useState(false);
  const [modalLatestRelease, setModalLatestRelease] = useState('');
  const [fsHover, setFsHover] = useState(false);
  const [fsFocusWithin, setFsFocusWithin] = useState(false);
  const [zoomMode, setZoomMode] = useState<ZoomMode>('fit');
  const [zoomScale, setZoomScale] = useState<number>(1);
  const [showZoomMenu, setShowZoomMenu] = useState(false);
  const [zoomMenuPos, setZoomMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [canvasDims, setCanvasDims] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [altHeld, setAltHeld] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const [dragOverDesktop, setDragOverDesktop] = useState(false);
  const [dropToast, setDropToast] = useState<{
    kind: 'uploading' | 'done' | 'error';
    title: string;
    meta?: string;
    detail?: string;
    pct?: number;
    isTransfer?: boolean;
    fileIndex?: number;
    fileCount?: number;
    doneBytes?: number;
    totalBytes?: number;
    speed?: string;
    eta?: string;
  } | null>(null);
  const dropAbortRef = useRef(false);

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
  const zoomBtnRef = useRef<HTMLButtonElement | null>(null);
  const zoomMenuRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollFocusRef = useRef<{ relX: number; relY: number; fx: number; fy: number } | null>(null);
  const panDragRef = useRef<{ startX: number; startY: number; startScrollLeft: number; startScrollTop: number } | null>(null);
  const zoomStateRef = useRef<{ mode: ZoomMode; scale: number; fitW: number; srcW: number }>({
    mode: 'fit',
    scale: 1,
    fitW: 1,
    srcW: 1,
  });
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
  const fileChunkAckListenersRef = useRef<Set<(ack: FileChunkAck) => void>>(new Set());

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

  const registerFileChunkAck = useCallback((fn: (ack: FileChunkAck) => void) => {
    fileChunkAckListenersRef.current.add(fn);
    return () => {
      fileChunkAckListenersRef.current.delete(fn);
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
        setCanvasDims((prev) =>
          prev.w === pkt.width && prev.h === pkt.height ? prev : { w: pkt.width, h: pkt.height }
        );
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
          setCanvasDims((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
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
        onHostInfo: (info) => {
          setHostInfo(info);
          if (info.agent_version) {
            onAgentVersionChange?.(deviceRef.current.id, info.agent_version);
          }
        },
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
        onFileChunkAck: (ack) => {
          fileChunkAckListenersRef.current.forEach((fn) => fn(ack));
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
        onLatency: (ms, rawMs) => {
          setLatency(ms);
          if (rawMs !== undefined) setRawLatency(rawMs);
        },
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

  // Observe desktop viewport size so zoom calculations stay exact across window resizes & sidebar toggles
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const sync = () => {
      const w = vp.clientWidth;
      const h = vp.clientHeight;
      setViewportSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(vp);
    return () => ro.disconnect();
  }, [visible, tab.activeView]);

  const srcCanvasW = canvasDims.w || hostInfo?.displays?.[displayIdx]?.width || 1920;
  const srcCanvasH = canvasDims.h || hostInfo?.displays?.[displayIdx]?.height || 1080;
  const fitRatio =
    viewportSize.w > 0 && viewportSize.h > 0
      ? Math.min(viewportSize.w / Math.max(1, srcCanvasW), viewportSize.h / Math.max(1, srcCanvasH))
      : 1;
  const fitCanvasW = Math.max(1, Math.round(srcCanvasW * fitRatio));
  const fitCanvasH = Math.max(1, Math.round(srcCanvasH * fitRatio));
  const isZoomed = zoomMode !== 'fit';

  zoomStateRef.current = {
    mode: zoomMode,
    scale: zoomScale,
    fitW: fitCanvasW,
    srcW: srcCanvasW,
  };

  const applyZoom = useCallback(
    (nextMode: ZoomMode, nextScale = 1, focalX?: number, focalY?: number) => {
      const vp = viewportRef.current;
      const canvas = canvasRef.current;
      if (nextMode === 'custom' && nextScale <= 1.02) {
        nextMode = 'fit';
        nextScale = 1;
      }
      if (nextMode === 'custom') {
        nextScale = Math.max(1.05, Math.min(4.0, Math.round(nextScale * 100) / 100));
      }
      if (vp && canvas && nextMode !== 'fit') {
        const vpRect = vp.getBoundingClientRect();
        const cRect = canvas.getBoundingClientRect();
        const fx = focalX !== undefined ? focalX : vpRect.width / 2;
        const fy = focalY !== undefined ? focalY : vpRect.height / 2;
        const relX = Math.max(0, Math.min(1, (vpRect.left + fx - cRect.left) / Math.max(1, cRect.width)));
        const relY = Math.max(0, Math.min(1, (vpRect.top + fy - cRect.top) / Math.max(1, cRect.height)));
        pendingScrollFocusRef.current = { relX, relY, fx, fy };
      } else {
        pendingScrollFocusRef.current = null;
      }
      setZoomMode(nextMode);
      setZoomScale(nextMode === 'custom' ? nextScale : 1);
    },
    []
  );

  // Restore exact cursor/center focal point right after DOM updates canvas dimensions (zero jump!)
  useLayoutEffect(() => {
    const vp = viewportRef.current;
    const canvas = canvasRef.current;
    if (!vp) return;
    if (zoomMode === 'fit') {
      vp.scrollLeft = 0;
      vp.scrollTop = 0;
      pendingScrollFocusRef.current = null;
      return;
    }
    const focus = pendingScrollFocusRef.current;
    if (!focus || !canvas) return;
    pendingScrollFocusRef.current = null;
    const vpRect = vp.getBoundingClientRect();
    const cRect = canvas.getBoundingClientRect();
    const canvasLeftInScroll = cRect.left - vpRect.left + vp.scrollLeft;
    const canvasTopInScroll = cRect.top - vpRect.top + vp.scrollTop;
    vp.scrollLeft = Math.max(0, Math.round(canvasLeftInScroll + focus.relX * cRect.width - focus.fx));
    vp.scrollTop = Math.max(0, Math.round(canvasTopInScroll + focus.relY * cRect.height - focus.fy));
  }, [zoomMode, zoomScale, canvasDims, viewportSize]);

  // Non-passive wheel listener: handles Mac trackpad pinch-to-zoom (ctrlKey) & Option+scroll pan cleanly without leaking to Windows
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const onNativeWheel = (e: WheelEvent) => {
      if (tab.activeView !== 'desktop') return;
      const zs = zoomStateRef.current;
      if (e.ctrlKey) {
        e.preventDefault();
        e.stopPropagation();
        const curScale =
          zs.mode === 'fit'
            ? 1.0
            : zs.mode === 'actual'
            ? Math.max(1.0, zs.srcW / Math.max(1, zs.fitW))
            : zs.scale;
        const factor = Math.exp(-e.deltaY * 0.01);
        const nextScale = Math.max(1.0, Math.min(4.0, curScale * factor));
        const vpRect = vp.getBoundingClientRect();
        const fx = e.clientX - vpRect.left;
        const fy = e.clientY - vpRect.top;
        if (nextScale <= 1.02) {
          applyZoom('fit', 1, fx, fy);
        } else {
          applyZoom('custom', nextScale, fx, fy);
        }
        return;
      }
      if (zs.mode !== 'fit' && e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        vp.scrollLeft += e.deltaX;
        vp.scrollTop += e.deltaY;
      }
    };
    vp.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => vp.removeEventListener('wheel', onNativeWheel);
  }, [tab.activeView, applyZoom]);

  // Track Option/Alt key for grab cursor hint when zoomed
  useEffect(() => {
    if (!isZoomed) {
      setAltHeld(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Alt') setAltHeld(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Alt') setAltHeld(false);
    };
    const onBlur = () => setAltHeld(false);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [isZoomed]);

  // Window-level smooth pan drag listeners while Option-dragging zoomed canvas
  useEffect(() => {
    if (!isPanning) return;
    const onMove = (e: MouseEvent) => {
      const drag = panDragRef.current;
      const vp = viewportRef.current;
      if (!drag || !vp) return;
      vp.scrollLeft = drag.startScrollLeft - (e.clientX - drag.startX);
      vp.scrollTop = drag.startScrollTop - (e.clientY - drag.startY);
    };
    const onUp = () => {
      panDragRef.current = null;
      setIsPanning(false);
      sessionRef.current?.sendInput({ kind: 'action', action: 'release_all' });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onUp);
    };
  }, [isPanning]);

  // Close zoom popover on outside click / Escape
  useEffect(() => {
    if (!showZoomMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (zoomMenuRef.current?.contains(t) || zoomBtnRef.current?.contains(t)) return;
      setShowZoomMenu(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowZoomMenu(false);
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [showZoomMenu]);

  const computeNormalizedCoords = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
    return { x, y };
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (panDragRef.current) return;
    if (status !== 'connected' || !sessionRef.current) return;
    const now = performance.now();
    if (now - lastMoveTsRef.current < 16) return; // cap at ~60Hz
    lastMoveTsRef.current = now;
    const { x, y } = computeNormalizedCoords(e);
    sessionRef.current.sendInput({ kind: 'mouse_move', x, y });
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    if (isZoomed && (e.altKey || e.button === 1)) {
      const vp = viewportRef.current;
      if (vp) {
        panDragRef.current = {
          startX: e.clientX,
          startY: e.clientY,
          startScrollLeft: vp.scrollLeft,
          startScrollTop: vp.scrollTop,
        };
        setIsPanning(true);
        sessionRef.current?.sendInput({ kind: 'action', action: 'release_all' });
      }
      return;
    }
    // Focus hidden Mac IME bridge input so both raw keys and local Chinese IME work seamlessly!
    imeInputRef.current?.focus({ preventScroll: true });
    if (status !== 'connected' || !sessionRef.current) return;
    void syncLocalClipboardToRemote(false);
    const { x, y } = computeNormalizedCoords(e);
    sessionRef.current.sendInput({ kind: 'mouse_down', button: e.button, x, y });
  };

  const handleMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    if (panDragRef.current) return;
    if (status !== 'connected' || !sessionRef.current) return;
    const { x, y } = computeNormalizedCoords(e);
    sessionRef.current.sendInput({ kind: 'mouse_up', button: e.button, x, y });
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (e.ctrlKey || (isZoomed && e.altKey)) return;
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

  const handlePingNow = async () => {
    const sess = sessionRef.current;
    if (!sess || status !== 'connected' || probingPing) return;
    setProbingPing(true);
    refocusDesktop();
    try {
      const res = await sess.measureLatencyBurst(3);
      if (!res) {
        showTimedDropToast({ kind: 'error', title: '测速超时，请检查网络连接' }, 2600);
        return;
      }
      const modeName =
        transport === 'LAN'
          ? '局域网直连'
          : transport === 'IPv6'
          ? '公网 IPv6 直连'
          : transport === 'P2P'
          ? 'P2P 直连'
          : 'VPS 加密中继';
      showTimedDropToast(
        {
          kind: 'done',
          title: `${modeName}即时测速：${res.median}ms`,
          meta: `最低 ${res.min}ms · 平均 ${res.avg}ms · 峰值 ${res.max}ms${tab.activeView === 'desktop' ? ` · ${fpsCount} FPS` : ''}`,
        },
        3200
      );
    } finally {
      setProbingPing(false);
    }
  };

  useEffect(() => {
    if (!showUpgradeConfirm || !window.timcontrol?.checkUpdate) return;
    let cancelled = false;
    setCheckingLatestRelease(true);
    void window.timcontrol
      .checkUpdate({
        repo: settings.githubRepo || 'ww7argentina-debug/timcontrol',
        token: settings.githubToken || '',
      })
      .then((res) => {
        if (!cancelled && res?.latestVersion) {
          setModalLatestRelease(res.latestVersion);
          onLatestVersionFound?.(res.latestVersion);
        }
      })
      .catch(() => {
        // Keep cached latestReleaseVersion if offline or rate-limited
      })
      .finally(() => {
        if (!cancelled) setCheckingLatestRelease(false);
      });
    return () => {
      cancelled = true;
    };
  }, [showUpgradeConfirm, settings.githubRepo, settings.githubToken, onLatestVersionFound]);

  const handleConfirmUpgrade = (force = false) => {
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
      settings.githubToken || '',
      force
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
    toast: {
      kind: 'uploading' | 'done' | 'error';
      title: string;
      meta?: string;
      detail?: string;
      pct?: number;
      isTransfer?: boolean;
      fileIndex?: number;
      fileCount?: number;
      doneBytes?: number;
      totalBytes?: number;
      speed?: string;
      eta?: string;
    },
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

  const sendDropFileReq = (req: Record<string, unknown>, timeoutMs = 45000): Promise<FileResp> => {
    const sess = sessionRef.current;
    if (!sess) {
      return Promise.resolve({ req_id: '', op: String(req.op || ''), ok: false, error: '连接已断开' });
    }
    const reqId = `drop-${Date.now()}-${++dropReqSeqRef.current}`;
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        pendingDropFileRef.current.delete(reqId);
        resolve({ req_id: reqId, op: String(req.op || ''), ok: false, error: '文件传输超时' });
      }, timeoutMs);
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

  const resolveDropTarget = async (
    dropX: number,
    dropY: number,
    onCanvas: boolean
  ): Promise<{ path: string; kind: 'folder' | 'desktop' }> => {
    if (onCanvas) {
      const resp = await sendDropFileReq({
        op: 'drop_target',
        x: dropX,
        y: dropY,
        display_index: displayIdx,
      });
      if (resp.ok && resp.path) {
        return {
          path: resp.path,
          kind: resp.target_kind === 'folder' ? 'folder' : 'desktop',
        };
      }
    }
    const desktopDir = await resolveRemoteDesktopDir();
    return { path: desktopDir, kind: 'desktop' };
  };

  const handleDesktopDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setDragOverDesktop(false);
    if (status !== 'connected' || !sessionRef.current) return;

    // Capture exact normalized drop coordinates on the remote screen BEFORE any async work!
    let dropX = 0.5;
    let dropY = 0.5;
    let onCanvas = false;
    const canvas = canvasRef.current;
    if (canvas) {
      const rect = canvas.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        dropX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        dropY = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
        onCanvas = true;
      }
    }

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
            detail: '请拖入单个或多个文件，或切换到顶部「文件」管理目录',
          },
          4500
        );
      }
      return;
    }

    try {
      dropAbortRef.current = false;
      const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
      showTimedDropToast({
        kind: 'uploading',
        isTransfer: true,
        title: '正在识别目标文件夹',
        fileIndex: 1,
        fileCount: files.length,
        doneBytes: 0,
        totalBytes,
        speed: '准备中',
        eta: '计算中...',
        detail: files[0].name,
        pct: 0,
      });

      const target = await resolveDropTarget(dropX, dropY, onCanvas);
      if (dropAbortRef.current) return;
      const targetDir = target.path;
      const targetLabel =
        target.kind === 'folder' ? `文件夹「${folderBaseName(targetDir)}」` : '远程桌面';
      const isWin = (hostInfo?.os || tab.device.os) === 'windows' || targetDir.includes('\\');
      const sep = isWin ? '\\' : '/';
      const useBin = supportsBinaryUpload(hostInfo?.agent_version);
      const startedAt = performance.now();
      let completedBytes = 0;
      let uploaded = 0;
      let lastPaintAt = 0;

      for (let i = 0; i < files.length; i++) {
        if (dropAbortRef.current) break;
        const file = files[i];
        const safeName = sanitizeRemoteFileName(file.name, isWin);
        const destPath = targetDir.endsWith(sep) ? targetDir + safeName : targetDir + sep + safeName;
        const tid = `d${Date.now().toString(36)}-${i}`;

        const startPct =
          totalBytes > 0
            ? Math.min(99, Math.round((completedBytes / totalBytes) * 100))
            : Math.round((i / files.length) * 100);
        const startElapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
        const curSpeedNum = completedBytes > 0 ? completedBytes / startElapsed : 0;

        showTimedDropToast({
          kind: 'uploading',
          isTransfer: true,
          title: `复制到${targetLabel}`,
          fileIndex: i + 1,
          fileCount: files.length,
          doneBytes: completedBytes,
          totalBytes,
          speed: curSpeedNum > 0 ? formatSpeed(curSpeedNum) : '准备中',
          eta: curSpeedNum > 0 ? formatETA(totalBytes - completedBytes, curSpeedNum) : '计算中...',
          detail: file.name,
          pct: startPct,
        });

        await streamUploadFile({
          session: sessionRef.current,
          file,
          remotePath: destPath,
          transferId: tid,
          useBinary: useBin,
          shouldAbort: () => dropAbortRef.current,
          sendFileReqTracked: sendDropFileReq,
          registerChunkAck: registerFileChunkAck,
          onBytesConfirmed: (fileDone) => {
            const now = performance.now();
            if (now - lastPaintAt < 80 && fileDone < file.size) return;
            lastPaintAt = now;
            const overallDone = completedBytes + fileDone;
            const totalPct =
              totalBytes > 0
                ? Math.min(100, Math.round((overallDone / totalBytes) * 100))
                : Math.round(((i + 1) / files.length) * 100);
            const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
            const bytesPerSec = overallDone / elapsedSec;
            showTimedDropToast({
              kind: 'uploading',
              isTransfer: true,
              title: `复制到${targetLabel}`,
              fileIndex: i + 1,
              fileCount: files.length,
              doneBytes: overallDone,
              totalBytes,
              speed: formatSpeed(bytesPerSec),
              eta: formatETA(totalBytes - overallDone, bytesPerSec),
              detail: file.name,
              pct: totalPct,
            });
          },
        });

        if (dropAbortRef.current) break;
        completedBytes += file.size;
        uploaded += 1;
      }

      if (dropAbortRef.current) {
        showTimedDropToast(
          {
            kind: 'error',
            isTransfer: true,
            title: '已取消文件复制',
            fileIndex: uploaded,
            fileCount: files.length,
            doneBytes: completedBytes,
            totalBytes,
            speed: '已停止',
            eta: `已完成 ${uploaded}/${files.length} 个`,
            detail: targetDir,
          },
          3500
        );
        return;
      }

      const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
      const avgSpeed = totalBytes > 0 ? formatSpeed(totalBytes / elapsedSec) : '完成';
      const summary =
        uploaded === 1
          ? `已复制到${targetLabel}`
          : `全部 ${uploaded} 个文件已复制到${targetLabel}`;
      const extra = skippedDirs > 0 ? `（跳过 ${skippedDirs} 个文件夹）` : '';
      showTimedDropToast(
        {
          kind: 'done',
          isTransfer: true,
          title: summary + extra,
          fileIndex: uploaded,
          fileCount: uploaded,
          doneBytes: totalBytes,
          totalBytes,
          speed: `均速 ${avgSpeed}`,
          eta: `耗时 ${elapsedSec.toFixed(1)}s`,
          detail: uploaded === 1 ? `${files[0].name} → ${targetDir}` : targetDir,
          pct: 100,
        },
        5200
      );
    } catch (err) {
      showTimedDropToast(
        {
          kind: 'error',
          isTransfer: true,
          title: '拖拽复制文件失败',
          detail: err instanceof Error ? err.message : String(err),
        },
        6000
      );
    }
  };

  const isWinlogon = hostInfo?.desktop_status?.toLowerCase().includes('winlogon');
  const fsBarOpen = !isFloatingFs || fullscreenBarPinned || fsHover || fsFocusWithin || showZoomMenu;
  const transportShort =
    transport === 'LAN'
      ? 'LAN'
      : transport === 'IPv6'
      ? 'IPv6'
      : transport === 'P2P'
      ? 'P2P'
      : '中继';

  const effectiveLatest = normalizeVersion(modalLatestRelease || latestReleaseVersion);
  const currentAgentVer = normalizeVersion(hostInfo?.agent_version || tab.device.version);
  const currentClientVer = normalizeVersion(appVersion);
  const agentCompareRef = effectiveLatest || currentClientVer;
  const agentNeedsUpgrade = Boolean(currentAgentVer && agentCompareRef && isVersionOlder(currentAgentVer, agentCompareRef));
  const agentUpToDate = Boolean(currentAgentVer && effectiveLatest && !isVersionOlder(currentAgentVer, effectiveLatest));
  const clientNeedsUpgrade = Boolean(currentClientVer && effectiveLatest && isVersionOlder(currentClientVer, effectiveLatest));

  const zoomLabel =
    zoomMode === 'fit' ? '适应' : zoomMode === 'actual' ? '1:1' : `${Math.round(zoomScale * 100)}%`;

  const currentZoomNumeric =
    zoomMode === 'fit'
      ? 1.0
      : zoomMode === 'actual'
      ? Math.max(1.0, srcCanvasW / Math.max(1, fitCanvasW))
      : zoomScale;

  const stepZoom = (delta: number) => {
    const next = Math.round((currentZoomNumeric + delta) * 100) / 100;
    if (next <= 1.02) {
      applyZoom('fit', 1);
    } else {
      applyZoom('custom', Math.min(4.0, next));
    }
  };

  const toggleZoomMenu = () => {
    if (showZoomMenu) {
      setShowZoomMenu(false);
      return;
    }
    const rect = zoomBtnRef.current?.getBoundingClientRect();
    if (rect) {
      const menuW = 212;
      const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, rect.right - menuW));
      setZoomMenuPos({ top: rect.bottom + 6, left });
    }
    setShowZoomMenu(true);
  };

  const canvasZoomStyle: React.CSSProperties | undefined =
    zoomMode === 'fit'
      ? undefined
      : zoomMode === 'actual'
      ? { width: srcCanvasW, height: srcCanvasH, maxWidth: 'none', maxHeight: 'none' }
      : {
          width: Math.max(1, Math.round(fitCanvasW * zoomScale)),
          height: Math.max(1, Math.round(fitCanvasH * zoomScale)),
          maxWidth: 'none',
          maxHeight: 'none',
        };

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
            {sidebarHidden ? <PanelLeftOpen size={13} /> : <PanelLeftClose size={13} />}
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
            <button
              type="button"
              className={`badge badge-btn ${transport === 'Relay' ? 'badge-blue' : 'badge-green'} ${probingPing ? 'probing' : ''}`}
              disabled={status !== 'connected' || probingPing}
              onClick={() => void handlePingNow()}
              title={`点击立即测速刷新延迟 · ${transport === 'LAN' ? '局域网直连' : transport === 'IPv6' ? '公网 IPv6 直连' : transport === 'P2P' ? 'P2P 打洞直连' : '海外 VPS 加密中继'}${latency !== null ? ` · 平滑延迟 ${latency}ms` : ''}${rawLatency !== null ? `（实时采样 ${rawLatency}ms）` : ''}${tab.activeView === 'desktop' && status === 'connected' ? ` · 实时帧率 ${fpsCount} FPS` : ''}`}
            >
              {probingPing ? (
                <RefreshCw size={11} className="spin" />
              ) : transport === 'LAN' ? (
                <Wifi size={11} />
              ) : (
                <Globe size={11} />
              )}
              {transportShort}
              {probingPing ? ' 测速中' : latency !== null ? ` ${latency}ms` : ''}
              {!probingPing && tab.activeView === 'desktop' && status === 'connected' ? ` · ${fpsCount}fps` : ''}
            </button>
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

              <button
                ref={zoomBtnRef}
                type="button"
                className={`btn btn-sm zoom-trigger-btn ${isZoomed ? 'btn-primary' : ''}`}
                onClick={toggleZoomMenu}
                title="视图缩放（支持触控板双指捏合缩放，放大后按住 ⌥Option 拖拽或滑动滚动条平移）"
              >
                <ZoomIn size={12} />
                <span className="zoom-trigger-label">{zoomLabel}</span>
                <ChevronDown size={11} style={{ opacity: 0.72 }} />
              </button>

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
            className={`btn btn-sm btn-with-dot ${agentNeedsUpgrade && !upgradingAgent ? 'has-update' : ''}`}
            title={
              agentNeedsUpgrade
                ? `被控端 v${currentAgentVer} 落后于 v${agentCompareRef}，点击一键远程升级`
                : `远程一键升级被控端（被控端 v${currentAgentVer || '未知'}${currentClientVer ? ` · 本机客户端 v${currentClientVer}` : ''}）`
            }
            disabled={status !== 'connected' || upgradingAgent}
            onClick={() => setShowUpgradeConfirm(true)}
          >
            <ArrowUpCircle size={12} className={upgradingAgent ? 'spin' : ''} />
            {upgradingAgent ? '升级中' : '升级'}
            {agentNeedsUpgrade && !upgradingAgent && <span className="toolbar-notify-dot" />}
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
          <div className="modal-card" style={{ width: 440 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-title" style={{ marginBottom: 12 }}>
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

            <div className="ver-compare-card">
              <div className="ver-compare-row">
                <span className="ver-compare-label">被控端（{tab.device.name}）</span>
                <div className="ver-compare-vals">
                  <span className="ver-chip muted">v{currentAgentVer || '未知'}</span>
                  {checkingLatestRelease && !effectiveLatest ? (
                    <span className="ver-status-muted">查询最新版...</span>
                  ) : effectiveLatest ? (
                    agentUpToDate ? (
                      <span className="ver-chip ok">已是最新</span>
                    ) : (
                      <>
                        <ArrowRight size={12} color="var(--text-muted)" />
                        <span className="ver-chip target">v{effectiveLatest}</span>
                      </>
                    )
                  ) : null}
                </div>
              </div>

              <div className="ver-compare-divider" />

              <div className="ver-compare-row">
                <span className="ver-compare-label">本机{isMac ? ' Mac ' : ''}客户端</span>
                <div className="ver-compare-vals">
                  <span className="ver-chip muted">v{currentClientVer || '未知'}</span>
                  {effectiveLatest && (
                    clientNeedsUpgrade ? (
                      <button
                        type="button"
                        className="ver-chip action"
                        onClick={() => {
                          setShowUpgradeConfirm(false);
                          onOpenSettings?.('update');
                        }}
                      >
                        可更新 v{effectiveLatest}
                      </button>
                    ) : (
                      <span className="ver-chip ok">已是最新</span>
                    )
                  )}
                </div>
              </div>
            </div>

            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.6, marginTop: 12 }}>
              将从 GitHub（<code style={{ color: '#93c5fd' }}>{settings.githubRepo || 'ww7argentina-debug/timcontrol'}</code>）拉取发布包。
              {agentUpToDate
                ? '当前被控端已是最新版本，如需修复异常仍可点击「强制重装」。'
                : '升级完成后被控端服务将自动重启并在数秒内无缝重连。'}
            </div>

            <div className="modal-footer">
              <button className="btn" onClick={() => setShowUpgradeConfirm(false)}>取消</button>
              <button
                className="btn btn-primary"
                onClick={() => handleConfirmUpgrade(agentUpToDate)}
              >
                <ArrowUpCircle size={13} />
                {agentUpToDate
                  ? '强制重装'
                  : effectiveLatest
                  ? `立即升级到 v${effectiveLatest}`
                  : '立即远程升级'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showZoomMenu && zoomMenuPos && (
        <div
          ref={zoomMenuRef}
          className="zoom-popover"
          style={{ top: zoomMenuPos.top, left: zoomMenuPos.left }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="zoom-step-bar">
            <button
              type="button"
              className="zoom-step-btn"
              disabled={!isZoomed}
              title="缩小 25%"
              onClick={() => stepZoom(-0.25)}
            >
              <Minus size={12} />
            </button>
            <span className="zoom-step-readout">{zoomLabel}</span>
            <button
              type="button"
              className="zoom-step-btn"
              disabled={currentZoomNumeric >= 4.0}
              title="放大 25%"
              onClick={() => stepZoom(0.25)}
            >
              <Plus size={12} />
            </button>
          </div>

          <div className="zoom-popover-divider" />

          <button
            type="button"
            className={`zoom-popover-item ${zoomMode === 'fit' ? 'active' : ''}`}
            onClick={() => {
              applyZoom('fit', 1);
              setShowZoomMenu(false);
              refocusDesktop();
            }}
          >
            <span>适应窗口</span>
            <span className="zoom-popover-right">
              <span className="zoom-popover-hint">Fit</span>
              {zoomMode === 'fit' && <Check size={12} />}
            </span>
          </button>

          {ZOOM_PRESETS.map((z) => {
            const active = zoomMode === 'custom' && Math.abs(zoomScale - z) < 0.01;
            return (
              <button
                key={z}
                type="button"
                className={`zoom-popover-item ${active ? 'active' : ''}`}
                onClick={() => {
                  applyZoom('custom', z);
                  setShowZoomMenu(false);
                  refocusDesktop();
                }}
              >
                <span>{Math.round(z * 100)}%</span>
                <span className="zoom-popover-right">
                  {active && <Check size={12} />}
                </span>
              </button>
            );
          })}

          <div className="zoom-popover-divider" />

          <button
            type="button"
            className={`zoom-popover-item ${zoomMode === 'actual' ? 'active' : ''}`}
            onClick={() => {
              applyZoom('actual', 1);
              setShowZoomMenu(false);
              refocusDesktop();
            }}
          >
            <span>原始像素 1:1</span>
            <span className="zoom-popover-right">
              <span className="zoom-popover-hint">{srcCanvasW}×{srcCanvasH}</span>
              {zoomMode === 'actual' && <Check size={12} />}
            </span>
          </button>

          <div className="zoom-popover-tip">
            双指捏合缩放 · 按住 {isMac ? '⌥' : 'Alt'} 拖拽平移
          </div>
        </div>
      )}

      {/* Desktop View */}
      <div
        className="desktop-shell"
        style={{ display: tab.activeView === 'desktop' ? 'flex' : 'none' }}
      >
      <div
        ref={viewportRef}
        className={`desktop-viewport ${isZoomed ? 'is-zoomed' : ''} ${dragOverDesktop ? 'drag-over-desktop' : ''}`}
        tabIndex={0}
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
        <div className={`desktop-stage ${isZoomed ? 'is-zoomed' : ''}`}>
          <canvas
            ref={canvasRef}
            className={`desktop-canvas ${isZoomed && altHeld ? (isPanning ? 'panning' : 'pan-ready') : ''}`}
            style={canvasZoomStyle}
            onMouseMove={handleMouseMove}
            onMouseDown={handleMouseDown}
            onMouseUp={handleMouseUp}
            onWheel={handleWheel}
            onContextMenu={(e) => e.preventDefault()}
          />
        </div>
      </div>

        {isZoomed && status === 'connected' && (
          <div className="zoom-hud-pill">
            <span className="zoom-hud-val">{zoomLabel}</span>
            <span className="zoom-hud-sep" />
            <span className="zoom-hud-tip">按住 {isMac ? '⌥' : 'Alt'} 拖拽平移</span>
            <button
              type="button"
              className="zoom-hud-reset"
              title="还原适应窗口"
              onClick={() => {
                applyZoom('fit', 1);
                refocusDesktop();
              }}
            >
              <RotateCcw size={11} />
              复位
            </button>
          </div>
        )}

        {dragOverDesktop && status === 'connected' && (
          <div className="desktop-drop-overlay">
            <div className="desktop-drop-card">
              <div className="desktop-drop-icon">
                <Upload size={26} />
              </div>
              <div className="desktop-drop-title">松手即可加密复制到远程电脑</div>
              <div className="desktop-drop-sub">
                拖到已打开的文件夹窗口将直传进该文件夹，拖到空白处则保存到桌面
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
        agentVersion={hostInfo?.agent_version}
        registerFileListener={registerFileListener}
        registerFileChunkAck={registerFileChunkAck}
      />

      {dropToast && (
        dropToast.isTransfer ? (
          <div className={`transfer-card ${dropToast.kind}`}>
            <div className="transfer-card-top">
              <div className={`transfer-icon-box ${dropToast.kind}`}>
                {dropToast.kind === 'uploading' ? (
                  <Upload size={16} />
                ) : dropToast.kind === 'done' ? (
                  <CheckCircle2 size={17} />
                ) : (
                  <ShieldAlert size={17} />
                )}
              </div>

              <div className="transfer-card-info">
                <div className="transfer-card-title">{dropToast.title}</div>
                <div className="transfer-card-sub">
                  {typeof dropToast.fileIndex === 'number' && typeof dropToast.fileCount === 'number' && dropToast.fileCount > 1 && (
                    <span className="transfer-count-pill">
                      {dropToast.fileIndex} / {dropToast.fileCount}
                    </span>
                  )}
                  <span className="transfer-filename" title={dropToast.detail}>
                    {dropToast.detail || '准备中...'}
                  </span>
                </div>
              </div>

              <div className="transfer-card-right">
                {typeof dropToast.pct === 'number' && (
                  <span className={`transfer-pct ${dropToast.kind}`}>
                    {dropToast.pct}%
                  </span>
                )}
                {dropToast.kind === 'uploading' && (
                  <button
                    type="button"
                    className="transfer-cancel-btn"
                    title="取消本次复制"
                    onClick={() => {
                      dropAbortRef.current = true;
                    }}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
            </div>

            {typeof dropToast.pct === 'number' && dropToast.kind !== 'error' && (
              <div className="transfer-progress-track">
                <div
                  className={`transfer-progress-fill ${dropToast.kind}`}
                  style={{ width: `${Math.max(2, dropToast.pct)}%` }}
                />
              </div>
            )}

            {(typeof dropToast.totalBytes === 'number' || dropToast.speed || dropToast.eta) && (
              <div className="transfer-card-stats">
                <span className="transfer-stat-bytes">
                  {typeof dropToast.doneBytes === 'number' && typeof dropToast.totalBytes === 'number'
                    ? `${formatBytes(dropToast.doneBytes)} / ${formatBytes(dropToast.totalBytes)}`
                    : ''}
                </span>
                <span className="transfer-stat-speed">{dropToast.speed || ''}</span>
                <span className="transfer-stat-eta">{dropToast.eta || ''}</span>
              </div>
            )}
          </div>
        ) : (
          <div className={`drop-toast ${dropToast.kind}`}>
            <div className="drop-toast-row">
              {dropToast.kind === 'uploading' ? (
                <RefreshCw size={15} className="spin" color="#60a5fa" style={{ flexShrink: 0 }} />
              ) : dropToast.kind === 'done' ? (
                <CheckCircle2 size={15} color="#34d399" style={{ flexShrink: 0 }} />
              ) : (
                <ShieldAlert size={15} color="#f87171" style={{ flexShrink: 0 }} />
              )}
              <div className="drop-toast-text">
                <div className="drop-toast-head">
                  <span className="drop-toast-title">{dropToast.title}</span>
                </div>
                {dropToast.meta && <div className="drop-toast-meta">{dropToast.meta}</div>}
                {dropToast.detail && <div className="drop-toast-detail">{dropToast.detail}</div>}
              </div>
            </div>
          </div>
        )
      )}
    </div>
  );
};
