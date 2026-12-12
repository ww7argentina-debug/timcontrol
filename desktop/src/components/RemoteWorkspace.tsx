import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  ArrowRight,
  ArrowUpCircle,
  BarChart3,
  Check,
  CheckCircle2,
  ChevronDown,
  ClipboardCopy,
  Cloud,
  Download,
  EthernetPort,
  FileDown,
  FolderOpen,
  Globe,
  KeyRound,
  Lock,
  Maximize2,
  Minimize2,
  Monitor,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  PinOff,
  RefreshCw,
  ShieldAlert,
  Terminal as TerminalIcon,
  Unplug,
  Upload,
  Volume2,
  VolumeX,
  Wifi,
  X,
  ZoomIn,
} from 'lucide-react';
import {
  AgentRenameOutcome,
  AgentUninstallOutcome,
  AgentUpgradeOutcome,
  RelayEnvInspectOutcome,
  RelayRoleSwitchOutcome,
  WangControlSession,
  SessionStatus,
  TransportKind,
} from '../lib/connection';
import { getEnabledRelays } from '../lib/relayClient';
import { getActiveVpsBinding, VPS_PROVIDERS_CHANGED_EVENT } from '../lib/vpsProvider';
import {
  buildBatchDoneSummary,
  buildUploadBatchFromLocalPaths,
  captureDroppedPayload,
  ExpandedUploadBatch,
  expandDroppedPayload,
  FileConflictDecision,
  FileConflictPromptData,
  formatConflictResolutionSummary,
  joinRemoteRelativePath,
  resolveUploadConflicts,
  streamUploadFile,
  supportsBinaryUpload,
} from '../lib/fileUpload';
import { downloadRemoteTreeToDir } from '../lib/fileDownload';
import { FileConflictModal } from './FileConflictModal';
import { compareVersions, isVersionOlder, normalizeVersion } from '../lib/version';
import { WebCodecsH264Decoder } from '../lib/h264Decoder';
import { RemoteAudioPlayer } from '../lib/audioPlayer';
import { MacKeymapMode, mapKeyboardCode } from '../lib/keymap';
import {
  AudioCodec,
  ClipboardFileRef,
  ClipboardPayload,
  ControlResp,
  DeviceInfo,
  FileChunkAck,
  FileDownloadBin,
  FileResp,
  FramePacket,
  H264FramePacket,
  HostInfo,
  LanNetworkInfo,
  SysNetInterface,
  SysStats,
  SysTrafficReport,
  TrafficConfigUpdate,
  TunnelCloseMsg,
  TunnelReadyMsg,
} from '../lib/protocol';
import { AppSettings, LocalLanMediumInfo, OpenTab, TabViewKind } from '../types';
import { isUnraidDevice } from '../lib/regions';
import { RemoteTerminal } from './RemoteTerminal';
import { FileManager } from './FileManager';
import { LanTunnelPanel, LanTunnelPanelHandle } from './LanTunnelPanel';
import { EmbeddedWebSession, EmbeddedWebView, QuickWebTargetItem } from './EmbeddedWebView';
import { ServerMonitor } from './ServerMonitor';
import { TrafficAnalytics } from './TrafficAnalytics';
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
  onEditSecret?: (device: DeviceInfo) => void;
  onOpenVpsPanel?: (device: DeviceInfo) => void;
  onDisconnect?: () => void;
  settings: AppSettings;
  relayLatencyByUrl?: Record<string, number>;
  isLanReachable?: boolean;
  onChangeView: (view: TabViewKind) => void;
  onConnectionChange?: (
    deviceId: string,
    connected: boolean,
    rotateFn: ((newSecret: string) => Promise<{ ok: boolean; message?: string; error?: string }>) | null,
    syncRelaysFn?:
      | ((
          relays: Array<{ url: string; secret: string }>,
          keepLoopback?: boolean
        ) => Promise<{ ok: boolean; message?: string; error?: string }>)
      | null,
    tabId?: string,
    routeInfo?: { transport?: TransportKind; relayName?: string; relayUrl?: string },
    upgradeFn?: ((repo: string, token: string, force?: boolean) => Promise<AgentUpgradeOutcome>) | null,
    renameFn?: ((newName: string) => Promise<AgentRenameOutcome>) | null,
    relayRoleFn?:
      | ((opts: {
          action: 'promote' | 'demote';
          domain?: string;
          relayPort?: number;
          tlsPort?: number;
          relaySecret?: string;
          certPath?: string;
          keyPath?: string;
          fallbackRelays?: Array<{ url: string; secret: string }>;
          githubRepo?: string;
          githubToken?: string;
        }) => Promise<RelayRoleSwitchOutcome>)
      | null,
    inspectRelayEnvFn?: (() => Promise<RelayEnvInspectOutcome>) | null,
    uninstallFn?: (() => Promise<AgentUninstallOutcome>) | null
  ) => void;
}

type QualityPreset = 'gaming-120' | 'lan-4k' | 'lan-fast' | 'smooth' | 'travel' | 'mobile';
type VideoCodecMode = 'h264' | 'hevc' | 'jpeg';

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
  'gaming-120': { label: '电竞 120Hz', quality: 86, max_fps: 120, maxWidth: 0, bitrate_kbps: 25000 },
  'lan-4k': { label: '原生 4K', quality: 84, max_fps: 60, maxWidth: 0, bitrate_kbps: 18000 },
  'lan-fast': { label: '极速 2K', quality: 76, max_fps: 60, maxWidth: 2560, bitrate_kbps: 10000 },
  smooth: { label: '流畅 1080p', quality: 68, max_fps: 60, maxWidth: 1920, bitrate_kbps: 5000 },
  travel: { label: '省流中转', quality: 48, max_fps: 30, maxWidth: 1600, bitrate_kbps: 1500 },
  mobile: { label: '极速移动', quality: 40, max_fps: 30, maxWidth: 1280, bitrate_kbps: 900 },
};

const IME_MODE_STORAGE_KEY = 'wangcontrol_ime_mode_v1';
type ImeBridgeMode = 'remote' | 'local';

function loadSavedImeMode(isWinHost: boolean): ImeBridgeMode {
  const fallback: ImeBridgeMode = isWinHost ? 'remote' : 'local';
  try {
    const raw = localStorage.getItem(IME_MODE_STORAGE_KEY);
    if (raw) {
      const map = JSON.parse(raw) as Record<string, string>;
      const val = map[isWinHost ? 'windows' : 'other'];
      if (val === 'remote' || val === 'local') return val;
    }
  } catch {
    // ignore
  }
  return fallback;
}

function saveImeMode(isWinHost: boolean, mode: ImeBridgeMode): void {
  try {
    const raw = localStorage.getItem(IME_MODE_STORAGE_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    map[isWinHost ? 'windows' : 'other'] = mode;
    localStorage.setItem(IME_MODE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore
  }
}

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
  onEditSecret,
  onOpenVpsPanel,
  onDisconnect,
  settings,
  relayLatencyByUrl,
  isLanReachable = false,
  onChangeView,
  onConnectionChange,
}) => {
  const [status, setStatus] = useState<SessionStatus>('connecting');
  const [statusDetail, setStatusDetail] = useState('正在初始化连接...');
  const [transport, setTransport] = useState<TransportKind | undefined>(undefined);
  const [activeRelayName, setActiveRelayName] = useState<string>('');
  const [activeRelayUrl, setActiveRelayUrl] = useState<string>('');
  const [latency, setLatency] = useState<number | null>(null);
  const [rawLatency, setRawLatency] = useState<number | null>(null);
  const [latencyHistory, setLatencyHistory] = useState<number[]>([]);
  const [dualLaneActive, setDualLaneActive] = useState(false);
  const [abrState, setAbrState] = useState<{ bitrateKbps: number; targetKbps: number } | null>(null);
  const [hostInfo, setHostInfo] = useState<HostInfo | null>(null);
  const [latestNetInterfaces, setLatestNetInterfaces] = useState<SysNetInterface[]>([]);
  const [displayIdx, setDisplayIdx] = useState(0);
  const [preset, setPreset] = useState<QualityPreset>('lan-4k');
  const [videoCodec, setVideoCodec] = useState<VideoCodecMode>('h264');
  const [clientHEVCSupported, setClientHEVCSupported] = useState(false);
  const initialIsWinHost = (tab.device.os || '').toLowerCase() === 'windows';
  const initialIsMacHost = (tab.device.os || '').toLowerCase() === 'darwin';
  const isWindowsHost = (hostInfo?.os || tab.device.os || '').toLowerCase() === 'windows';
  const isMacHost = (hostInfo?.os || tab.device.os || '').toLowerCase() === 'darwin';
  const [keymapMode, setKeymapMode] = useState<MacKeymapMode>(() => {
    if (initialIsMacHost) {
      // Mac -> Mac defaults to native Command passthrough; Win -> Mac defaults to Ctrl -> Command!
      return isMac ? 'raw' : 'cmd-to-ctrl';
    }
    return settings.macKeymapMode;
  });
  const userToggledKeymapRef = useRef(false);
  const [imeMode, setImeMode] = useState<ImeBridgeMode>(() => loadSavedImeMode(initialIsWinHost));
  const imeModeRef = useRef<ImeBridgeMode>(imeMode);
  imeModeRef.current = imeMode;
  const [imePreedit, setImePreedit] = useState('');
  const [imeAnchor, setImeAnchor] = useState<{ x: number; y: number }>({ x: 48, y: 48 });
  const [domFullscreen, setDomFullscreen] = useState(false);
  const [fpsCount, setFpsCount] = useState(0);
  const [probingPing, setProbingPing] = useState(false);
  const [localLanInfo, setLocalLanInfo] = useState<LocalLanMediumInfo | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const confirmDisconnectTimerRef = useRef<number | null>(null);
  const [upgradingAgent, setUpgradingAgent] = useState(false);
  const pendingUpgradeRef = useRef<{
    reqId: string;
    initialVer: string;
    timer: number;
    resolve: (outcome: AgentUpgradeOutcome) => void;
  } | null>(null);
  const [showUpgradeConfirm, setShowUpgradeConfirm] = useState(false);
  const [checkingLatestRelease, setCheckingLatestRelease] = useState(false);
  const [modalLatestRelease, setModalLatestRelease] = useState('');
  const [fsHover, setFsHover] = useState(false);
  const [fsFocusWithin, setFsFocusWithin] = useState(false);
  const [winScalePct, setWinScalePct] = useState<number>(0);
  const [winRecScalePct, setWinRecScalePct] = useState<number>(0);
  const [winAvailScales, setWinAvailScales] = useState<number[]>([]);
  const [applyingScale, setApplyingScale] = useState(false);
  const tunnelPanelRef = useRef<LanTunnelPanelHandle | null>(null);
  const [embeddedWeb, setEmbeddedWeb] = useState<EmbeddedWebSession | null>(null);
  const [webStarting, setWebStarting] = useState(false);
  const [webError, setWebError] = useState<string | undefined>(undefined);
  const [quickWebTargets, setQuickWebTargets] = useState<QuickWebTargetItem[]>([]);
  const isUnraidHost = isUnraidDevice(tab.device);
  const [showScaleMenu, setShowScaleMenu] = useState(false);
  const [scaleMenuPos, setScaleMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [hasKiwiBinding, setHasKiwiBinding] = useState<boolean>(() => Boolean(getActiveVpsBinding(tab.device.id)));

  useEffect(() => {
    const sync = () => setHasKiwiBinding(Boolean(getActiveVpsBinding(tab.device.id)));
    sync();
    window.addEventListener(VPS_PROVIDERS_CHANGED_EVENT, sync);
    return () => window.removeEventListener(VPS_PROVIDERS_CHANGED_EVENT, sync);
  }, [tab.device.id]);

  const [audioEnabled, setAudioEnabled] = useState(false); // Default muted on connect
  const [audioVolume, setAudioVolume] = useState<number>(() => {
    try {
      const saved = parseFloat(localStorage.getItem('wangcontrol_audio_volume') || '1');
      return Number.isFinite(saved) ? Math.max(0, Math.min(1, saved)) : 1;
    } catch {
      return 1;
    }
  });
  const [muteRemoteAudio, setMuteRemoteAudio] = useState<boolean>(() => {
    try {
      return localStorage.getItem('wangcontrol_audio_mute_remote') === '1';
    } catch {
      return false;
    }
  });
  const [clientAACSupported, setClientAACSupported] = useState(true);
  const [activeAudioCodec, setActiveAudioCodec] = useState<number | null>(null);
  const [audioStreamReceiving, setAudioStreamReceiving] = useState(false);
  const lastAudioRxAtRef = useRef(0);
  const [showAudioMenu, setShowAudioMenu] = useState(false);
  const [audioMenuPos, setAudioMenuPos] = useState<{ top: number; left: number } | null>(null);
  const audioBtnRef = useRef<HTMLDivElement | null>(null);
  const audioMenuRef = useRef<HTMLDivElement | null>(null);
  const audioPlayerRef = useRef<RemoteAudioPlayer | null>(null);
  const audioEnabledRef = useRef(false);
  const muteRemoteAudioRef = useRef(muteRemoteAudio);
  const clientAACSupportedRef = useRef(true);
  audioEnabledRef.current = audioEnabled;
  muteRemoteAudioRef.current = muteRemoteAudio;
  clientAACSupportedRef.current = clientAACSupported;
  const [dragOverDesktop, setDragOverDesktop] = useState(false);
  const [dropToast, setDropToast] = useState<{
    kind: 'uploading' | 'downloading' | 'done' | 'error';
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
    revealPath?: string;
  } | null>(null);
  const [remoteClipCard, setRemoteClipCard] = useState<{
    mode: 'offer' | 'ready';
    files: ClipboardFileRef[];
    totalBytes: number;
    totalFiles: number;
    truncated?: boolean;
    stagedPaths?: string[];
  } | null>(null);
  const remoteClipCardTimerRef = useRef<number | null>(null);
  const lastRemoteClipStagedPathsRef = useRef<Set<string>>(new Set());
  const lastMouseNormRef = useRef<{ x: number; y: number; onCanvas: boolean }>({ x: 0.5, y: 0.5, onCanvas: false });
  const pullRemoteClipFilesRef = useRef<
    (files: ClipboardFileRef[], targetMode: 'clipboard' | 'folder') => Promise<void>
  >(async () => {});
  const dropAbortRef = useRef(false);
  const dropBusyRef = useRef(false);
  const [dropConflict, setDropConflict] = useState<FileConflictPromptData | null>(null);
  const dropConflictRef = useRef<FileConflictPromptData | null>(null);
  dropConflictRef.current = dropConflict;
  const dropConflictResolverRef = useRef<((decision: FileConflictDecision) => void) | null>(null);

  const resolveDropConflict = useCallback((decision: FileConflictDecision) => {
    const fn = dropConflictResolverRef.current;
    dropConflictResolverRef.current = null;
    setDropConflict(null);
    fn?.(decision);
  }, []);

  useEffect(() => {
    if (status !== 'connected' && dropConflictResolverRef.current) {
      resolveDropConflict({ action: 'cancel', applyToAll: false });
    }
  }, [status, resolveDropConflict]);

  useEffect(() => {
    return () => {
      if (dropConflictResolverRef.current) {
        const fn = dropConflictResolverRef.current;
        dropConflictResolverRef.current = null;
        fn({ action: 'cancel', applyToAll: false });
      }
    };
  }, []);

  const fullscreen = isWindowFullscreen || domFullscreen;
  const effectiveDisplays = hostInfo?.displays || tab.device.displays;
  const isHeadlessHost =
    (hostInfo?.desktop_status || '').toLowerCase().startsWith('headless') ||
    ((hostInfo?.os || tab.device.os) === 'linux' &&
      Array.isArray(effectiveDisplays) &&
      effectiveDisplays.length === 1 &&
      (effectiveDisplays[0]?.name || '').toLowerCase() === 'headless');
  const isFloatingFs = !isHeadlessHost && fullscreen && tab.activeView === 'desktop';
  const userPickedPresetTierRef = useRef<'lan' | 'direct' | 'relay' | null>(null);
  const lastTransportTierRef = useRef<'lan' | 'direct' | 'relay' | null>(null);
  const autoSwitchedTerminalRef = useRef(false);
  const activeViewRef = useRef(tab.activeView);
  activeViewRef.current = tab.activeView;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const onChangeViewRef = useRef(onChangeView);
  onChangeViewRef.current = onChangeView;
  const deviceRef = useRef(tab.device);
  deviceRef.current = tab.device;
  const relayLatencyRef = useRef<Record<string, number> | undefined>(relayLatencyByUrl);
  relayLatencyRef.current = relayLatencyByUrl;
  const accessSecretRef = useRef(tab.accessSecret);
  const lastClipKeyRef = useRef('');
  const pendingPasteSyncRef = useRef(false);
  const fsHideTimerRef = useRef<number | null>(null);
  const dragDepthRef = useRef(0);
  const remoteDesktopDirRef = useRef('');
  const dropReqSeqRef = useRef(0);
  const dropToastTimerRef = useRef<number | null>(null);
  const hostVersionRef = useRef<string>('');
  const upgradeWatchRef = useRef<{ targetVersion: string; prevVersion: string; timer: number } | null>(null);
  const pendingControlRef = useRef<Map<string, (resp: ControlResp) => void>>(new Map());
  const pendingDropFileRef = useRef<Map<string, (resp: FileResp) => void>>(new Map());

  const clipPayloadKey = (p: ClipboardPayload): string => {
    if (p.files && p.files.length > 0) {
      const sig = p.files.map((f) => `${f.path}:${f.size}:${f.file_count || 0}`).join('|');
      return `files:${p.total_files || p.files.length}:${p.total_bytes || 0}:${sig.slice(0, 160)}:${sig.slice(-64)}`;
    }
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
    if (window.wangcontrol?.readClipboardPayload) {
      payload = await window.wangcontrol.readClipboardPayload();
    } else if (window.wangcontrol) {
      const txt = await window.wangcontrol.readClipboard();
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
  const scaleBtnRef = useRef<HTMLButtonElement | null>(null);
  const scaleMenuRef = useRef<HTMLDivElement | null>(null);
  const imeInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const canvasCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const paintChainRef = useRef<Promise<void>>(Promise.resolve());
  const h264DecoderRef = useRef<WebCodecsH264Decoder | null>(null);
  const lastVideoDrawTsRef = useRef(0);
  const lastVideoDimsRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const lastStreamCfgRef = useRef<Parameters<WangControlSession['sendConfig']>[0] | null>(null);
  const sessionRef = useRef<WangControlSession | null>(null);
  const frameCounterRef = useRef(0);
  const lastMoveTsRef = useRef(0);

  const termDataListenersRef = useRef<Set<(id: string, b64: string) => void>>(new Set());
  const termCloseListenersRef = useRef<Set<(id: string, reason: string) => void>>(new Set());
  const fileListenersRef = useRef<Set<(resp: FileResp) => void>>(new Set());
  const fileChunkAckListenersRef = useRef<Set<(ack: FileChunkAck) => void>>(new Set());
  const fileDownloadBinListenersRef = useRef<Set<(pkt: FileDownloadBin) => void>>(new Set());
  const tunnelReadyListenersRef = useRef<Set<(msg: TunnelReadyMsg) => void>>(new Set());
  const tunnelDataListenersRef = useRef<Set<(id: number, data: Uint8Array) => void>>(new Set());
  const tunnelCloseListenersRef = useRef<Set<(msg: TunnelCloseMsg) => void>>(new Set());

  // Auto-open Unraid / default LAN WebUI tunnel whenever the user switches to the 'web' view
  useEffect(() => {
    if (status !== 'connected') {
      setEmbeddedWeb(null);
      setWebStarting(false);
      return;
    }
    if (tab.activeView === 'web' && !embeddedWeb && !webStarting) {
      void tunnelPanelRef.current?.openDefaultWeb();
    }
  }, [tab.activeView, status, embeddedWeb, webStarting]);

  const handleOpenEmbeddedWeb = useCallback(
    (sess: EmbeddedWebSession) => {
      setEmbeddedWeb(sess);
      setWebError(undefined);
      onChangeView('web');
    },
    [onChangeView]
  );

  const handleWebStartingChange = useCallback((starting: boolean, err?: string) => {
    setWebStarting(starting);
    if (err !== undefined) setWebError(err);
    else if (starting) setWebError(undefined);
  }, []);

  const handleTunnelStopped = useCallback((ruleId: string) => {
    setEmbeddedWeb((prev) => (prev && prev.ruleId === ruleId ? null : prev));
  }, []);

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

  const registerFileDownloadBin = useCallback((fn: (pkt: FileDownloadBin) => void) => {
    fileDownloadBinListenersRef.current.add(fn);
    return () => {
      fileDownloadBinListenersRef.current.delete(fn);
    };
  }, []);

  const registerTunnelReady = useCallback((fn: (msg: TunnelReadyMsg) => void) => {
    tunnelReadyListenersRef.current.add(fn);
    return () => {
      tunnelReadyListenersRef.current.delete(fn);
    };
  }, []);

  const registerTunnelData = useCallback((fn: (id: number, data: Uint8Array) => void) => {
    tunnelDataListenersRef.current.add(fn);
    return () => {
      tunnelDataListenersRef.current.delete(fn);
    };
  }, []);

  const registerTunnelClose = useCallback((fn: (msg: TunnelCloseMsg) => void) => {
    tunnelCloseListenersRef.current.add(fn);
    return () => {
      tunnelCloseListenersRef.current.delete(fn);
    };
  }, []);

  const requestLanNetworkInfo = useCallback((): Promise<LanNetworkInfo | null> => {
    const sess = sessionRef.current;
    if (!sess) return Promise.resolve(null);
    const reqId = `laninfo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        pendingControlRef.current.delete(reqId);
        resolve(null);
      }, 8000);
      pendingControlRef.current.set(reqId, (resp) => {
        clearTimeout(timer);
        resolve(resp.ok && resp.lan_network ? resp.lan_network : null);
      });
      sess.requestLanNetworkInfo(reqId);
    });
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
        canvasCtxRef.current = null;
      }
      const ctx = canvasCtxRef.current || canvas.getContext('2d', { alpha: false, desynchronized: true });
      if (ctx) {
        canvasCtxRef.current = ctx;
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
    lastVideoDimsRef.current = { w: pkt.width, h: pkt.height };
    if (!h264DecoderRef.current) {
      h264DecoderRef.current = new WebCodecsH264Decoder(
        (videoFrame, pendingQueue) => {
          // Draw immediately onto the desynchronized GPU canvas and release VideoFrame right away:
          // eliminates 60Hz-vs-60Hz requestAnimationFrame beat-frequency frame drops, macOS ProMotion
          // 48Hz idle rAF throttling, and up to 16.7ms of extra VSync wait latency!
          try {
            if (!visibleRef.current || activeViewRef.current !== 'desktop') {
              return;
            }
            const now = performance.now();
            // Burst guard: only skip drawing an intermediate frame when newer frames are already
            // queued in VideoDecoder AND we just drew < 4ms ago (e.g. TCP burst recovery).
            if (pendingQueue >= 2 && now - lastVideoDrawTsRef.current < 4) {
              return;
            }
            const canvas = canvasRef.current;
            if (!canvas) return;
            const w = videoFrame.displayWidth || lastVideoDimsRef.current.w;
            const h = videoFrame.displayHeight || lastVideoDimsRef.current.h;
            if (w <= 0 || h <= 0) return;
            if (canvas.width !== w || canvas.height !== h) {
              canvas.width = w;
              canvas.height = h;
              canvasCtxRef.current = null;
            }
            const ctx = canvasCtxRef.current || canvas.getContext('2d', { alpha: false, desynchronized: true });
            if (ctx) {
              canvasCtxRef.current = ctx;
              ctx.drawImage(videoFrame, 0, 0, w, h);
              lastVideoDrawTsRef.current = now;
              frameCounterRef.current += 1;
            }
          } finally {
            try {
              videoFrame.close();
            } catch {
              // ignore
            }
          }
        },
        (reason) => {
          // Auto-fallback to incremental JPEG if hardware/software H.264 decoder encounters persistent errors
          setVideoCodec('jpeg');
          h264DecoderRef.current?.reset();
          if (dropToastTimerRef.current) clearTimeout(dropToastTimerRef.current);
          setDropToast({
            kind: 'done',
            title: '视频硬解异常，已自动切换为分块增量流',
            detail: reason ? `原因：${reason}` : '可随时点击工具栏编码按钮重新切换',
          });
          dropToastTimerRef.current = window.setTimeout(() => setDropToast(null), 5000);
        },
        (reason) => {
          // If HEVC encounters an error on this platform, cleanly step down to H.264 instead of JPEG
          setVideoCodec('h264');
          h264DecoderRef.current?.reset();
          if (dropToastTimerRef.current) clearTimeout(dropToastTimerRef.current);
          setDropToast({
            kind: 'done',
            title: 'H.265 硬解异常，已自动回退到 H.264 硬解',
            detail: reason || undefined,
          });
          dropToastTimerRef.current = window.setTimeout(() => setDropToast(null), 4000);
        },
        () => {
          const lastCfg = lastStreamCfgRef.current;
          if (lastCfg && !lastCfg.pause_video && sessionRef.current) {
            sessionRef.current.sendConfig({ ...lastCfg, request_keyframe: true });
          }
        }
      );
    }
    h264DecoderRef.current.decode(pkt.width, pkt.height, pkt.keyframe, pkt.data, pkt.hevc);
  }, []);

  useEffect(() => {
    let alive = true;
    void WebCodecsH264Decoder.isHEVCSupported().then((ok) => {
      if (alive) setClientHEVCSupported(ok);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    return () => {
      h264DecoderRef.current?.reset();
      h264DecoderRef.current = null;
    };
  }, []);

  useEffect(() => {
    let lastTs = performance.now();
    const timer = window.setInterval(() => {
      const now = performance.now();
      const elapsedSec = Math.max(0.25, (now - lastTs) / 1000);
      lastTs = now;
      const count = frameCounterRef.current;
      frameCounterRef.current = 0;
      setFpsCount(Math.round(count / elapsedSec));
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const onFs = () => setDomFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  const enabledRelays = getEnabledRelays(settings);
  const enabledRelaysKey = JSON.stringify(enabledRelays.map((r) => [r.url, r.secret, r.name]));

  useEffect(() => {
    autoSwitchedTerminalRef.current = false;
  }, [tab.tabId]);

  useEffect(() => {
    setLatency(null);
    setRawLatency(null);
    setLatencyHistory([]);
    setDualLaneActive(false);
    setAbrState(null);
    const sess = new WangControlSession(
      {
        device: deviceRef.current,
        accessSecret: accessSecretRef.current,
        relayUrl: settings.relayUrl,
        relaySecret: settings.relaySecret,
        relays: enabledRelays.map((r) => ({ url: r.url, secret: r.secret, name: r.name })),
        preferredRelayUrl: tab.preferredRelayUrl,
        preferredRelayName: tab.preferredRelayName,
        directEndpoint: tab.directEndpoint,
        relayLatencyByUrl: relayLatencyRef.current,
        routeMode: tab.routeMode,
      },
      {
        onStatus: (st, detail, tr, relayName, relayUrl) => {
          setStatus(st);
          if (detail) setStatusDetail(detail);
          if (st !== 'connected') {
            remoteDesktopDirRef.current = '';
            setDualLaneActive(false);
            setAbrState(null);
            if (remoteClipCardTimerRef.current) {
              clearTimeout(remoteClipCardTimerRef.current);
              remoteClipCardTimerRef.current = null;
            }
            setRemoteClipCard(null);
          }
          if (tr) {
            setTransport(tr);
            setActiveRelayName(tr === 'Relay' ? relayName || tab.preferredRelayName || '' : '');
            setActiveRelayUrl(tr === 'Relay' ? relayUrl || tab.preferredRelayUrl || '' : '');
            // Auto-adapt quality preset whenever connecting on a new network tier (e.g. leaving
            // home LAN -> cellular Relay never stays stuck blasting 4K over high-RTT relay!),
            // while respecting manual preset choices within the current tier.
            if (st === 'connected') {
              const tier: 'lan' | 'direct' | 'relay' =
                tr === 'LAN' ? 'lan' : tr === 'Relay' ? 'relay' : 'direct';
              const tierChanged = lastTransportTierRef.current !== tier;
              lastTransportTierRef.current = tier;
              if (tierChanged && userPickedPresetTierRef.current !== tier) {
                userPickedPresetTierRef.current = null;
                setPreset(tier === 'lan' ? 'lan-4k' : tier === 'relay' ? 'travel' : 'lan-fast');
              }
            }
          }
        },
        onHostInfo: (info) => {
          setHostInfo(info);
          const gotVer = normalizeVersion(info.agent_version);
          if (gotVer) {
            hostVersionRef.current = gotVer;
            onAgentVersionChange?.(deviceRef.current.id, info.agent_version);
            const pu = pendingUpgradeRef.current;
            if (pu && (!pu.initialVer || compareVersions(gotVer, pu.initialVer) > 0)) {
              window.clearTimeout(pu.timer);
              pendingControlRef.current.delete(pu.reqId);
              pendingUpgradeRef.current = null;
              pu.resolve({
                ok: true,
                updated: true,
                restarting: false,
                version: gotVer,
                message: `已确认升级至 v${gotVer}`,
              });
            }
          }
          if (info.display_scale && info.display_scale > 0) {
            setWinScalePct(info.display_scale);
          }
          if (info.recommended_scale && info.recommended_scale > 0) {
            setWinRecScalePct(info.recommended_scale);
          }
          if (info.available_scales && info.available_scales.length > 0) {
            setWinAvailScales(info.available_scales);
          }
          const watch = upgradeWatchRef.current;
          if (watch && gotVer) {
            const reachedTarget =
              (watch.targetVersion && compareVersions(gotVer, watch.targetVersion) >= 0) ||
              (watch.prevVersion && compareVersions(gotVer, watch.prevVersion) > 0);
            if (reachedTarget) {
              clearTimeout(watch.timer);
              upgradeWatchRef.current = null;
              setUpgradingAgent(false);
              showTimedDropToast(
                {
                  kind: 'done',
                  title: `被控端重启成功，已运行 v${gotVer}`,
                  detail: `主机「${deviceRef.current.name}」${watch.prevVersion && watch.prevVersion !== gotVer ? `已从 v${watch.prevVersion} 升级并` : ''}自动重连就绪`,
                },
                6500
              );
            }
          }
        },
        onFrame: (pkt) => {
          void paintFrame(pkt);
        },
        onH264Frame: (pkt) => {
          paintH264Frame(pkt);
        },
        onAudioFrame: (pkt) => {
          audioPlayerRef.current?.feedPacket(pkt);
          lastAudioRxAtRef.current = Date.now();
          setActiveAudioCodec((prev) => (prev === pkt.codec ? prev : pkt.codec));
          setAudioStreamReceiving(true);
        },
        onClipboard: (payload) => {
          const key = clipPayloadKey(payload);
          if (key && key === lastClipKeyRef.current) return;
          if (key) lastClipKeyRef.current = key;
          if (payload.files && payload.files.length > 0) {
            const totalBytes =
              payload.total_bytes || payload.files.reduce((acc, f) => acc + (f.size || 0), 0);
            const totalFiles = payload.total_files || payload.files.length;
            const autoCapBytes = 100 * 1024 * 1024;
            const autoCapFiles = 200;
            const canAutoStage =
              !payload.truncated &&
              totalBytes <= autoCapBytes &&
              totalFiles <= autoCapFiles &&
              !dropBusyRef.current &&
              Boolean(window.wangcontrol?.clipCacheBegin && window.wangcontrol?.writeClipboardFiles);
            if (canAutoStage) {
              void pullRemoteClipFilesRef.current(payload.files, 'clipboard');
            } else {
              if (remoteClipCardTimerRef.current) {
                clearTimeout(remoteClipCardTimerRef.current);
                remoteClipCardTimerRef.current = null;
              }
              setRemoteClipCard({
                mode: 'offer',
                files: payload.files,
                totalBytes,
                totalFiles,
                truncated: payload.truncated,
              });
            }
            return;
          }
          lastRemoteClipStagedPathsRef.current.clear();
          if (remoteClipCardTimerRef.current) {
            clearTimeout(remoteClipCardTimerRef.current);
            remoteClipCardTimerRef.current = null;
          }
          setRemoteClipCard(null);
          if (window.wangcontrol?.writeClipboardPayload) {
            void window.wangcontrol.writeClipboardPayload(payload);
          } else if (window.wangcontrol && payload.text) {
            void window.wangcontrol.writeClipboard(payload.text);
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
        onFileDownloadBin: (pkt) => {
          fileDownloadBinListenersRef.current.forEach((fn) => fn(pkt));
        },
        onTunnelReady: (msg) => {
          tunnelReadyListenersRef.current.forEach((fn) => fn(msg));
        },
        onTunnelData: (id, data) => {
          tunnelDataListenersRef.current.forEach((fn) => fn(id, data));
        },
        onTunnelClose: (msg) => {
          tunnelCloseListenersRef.current.forEach((fn) => fn(msg));
        },
        onControlResp: (resp) => {
          if (resp.op === 'abr_state') {
            if (resp.bitrate_kbps && resp.target_bitrate_kbps) {
              setAbrState({ bitrateKbps: resp.bitrate_kbps, targetKbps: resp.target_bitrate_kbps });
            } else {
              setAbrState(null);
            }
            return;
          }
          const pending = pendingControlRef.current.get(resp.req_id);
          if (pending) {
            pendingControlRef.current.delete(resp.req_id);
            pending(resp);
            return;
          }
          if (resp.op === 'upgrade') {
            if (upgradeWatchRef.current) {
              clearTimeout(upgradeWatchRef.current.timer);
              upgradeWatchRef.current = null;
            }
            if (resp.ok) {
              if (resp.restarting) {
                const targetVer = normalizeVersion(resp.version);
                const prevVer = hostVersionRef.current;
                showTimedDropToast(
                  {
                    kind: 'uploading',
                    title: `安装包已替换，等待被控端重启并验证${targetVer ? ` v${targetVer}` : ''}...`,
                    detail: '服务将在数秒内自动重启并无缝重连',
                  },
                  0
                );
                const timer = window.setTimeout(() => {
                  upgradeWatchRef.current = null;
                  setUpgradingAgent(false);
                  const liveVer = hostVersionRef.current || prevVer;
                  if (targetVer && liveVer && compareVersions(liveVer, targetVer) >= 0) {
                    showTimedDropToast(
                      {
                        kind: 'done',
                        title: `被控端重启成功，已运行 v${liveVer}`,
                        detail: `主机「${deviceRef.current.name}」已重连就绪`,
                      },
                      6000
                    );
                  } else {
                    showTimedDropToast(
                      {
                        kind: 'error',
                        title: '新版本已写入，但被控端服务尚未完成重启',
                        detail: `当前运行仍为 ${liveVer ? `v${liveVer}` : '旧版本'}，重启该主机的系统服务后立即生效`,
                      },
                      8000
                    );
                  }
                }, 25000);
                upgradeWatchRef.current = { targetVersion: targetVer, prevVersion: prevVer, timer };
              } else {
                setUpgradingAgent(false);
                showTimedDropToast(
                  {
                    kind: 'done',
                    title: '被控端已是最新版本',
                    detail: resp.message || (resp.version ? `当前版本 v${normalizeVersion(resp.version)}` : undefined),
                  },
                  5000
                );
              }
            } else {
              setUpgradingAgent(false);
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
        onDualLaneChange: (active) => {
          setDualLaneActive(active);
        },
        onLatency: (ms, rawMs) => {
          setLatency(ms);
          if (rawMs !== undefined) setRawLatency(rawMs);
          const sample = rawMs !== undefined ? rawMs : ms;
          setLatencyHistory((prev) => {
            const next = [...prev, sample];
            return next.length > 45 ? next.slice(-45) : next;
          });
        },
      }
    );
    sessionRef.current = sess;
    void sess.connect();

    return () => {
      if (upgradeWatchRef.current) {
        clearTimeout(upgradeWatchRef.current.timer);
        upgradeWatchRef.current = null;
      }
      pendingControlRef.current.clear();
      pendingDropFileRef.current.clear();
      remoteDesktopDirRef.current = '';
      sess.disconnect();
      sessionRef.current = null;
    };
  }, [tab.tabId, tab.routeMode, tab.preferredRelayUrl, tab.directEndpoint, enabledRelaysKey, paintFrame]);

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

  // Keep live device metadata (e.g. freshly discovered lan_ips) synced onto active session without tearing it down
  useEffect(() => {
    sessionRef.current?.updateDevice(tab.device);
  }, [tab.device]);

  // Automatic LAN Promotion & Fast Network-Switch Detection:
  // 1. When macOS/Windows switches Wi-Fi SSID / Hotspot / Ethernet, immediately probe active session
  //    health (~1.5s dead-socket failover instead of ~10s) and check if home LAN became reachable.
  // 2. While connected on Direct / IPv6 / P2P / Relay in 'auto' mode for a home LAN device, probe its
  //    private LAN IP:port (proxy-free TCP SYN) on network change, LAN discovery, and every 6s so
  //    returning home from a cellular hotspot seamlessly promotes all open tabs back to LAN (~2-5ms)!
  const statusRef = useRef<SessionStatus>(status);
  statusRef.current = status;
  const transportRef = useRef<TransportKind | undefined>(transport);
  transportRef.current = transport;
  const upgradingAgentRef = useRef<boolean>(upgradingAgent);
  upgradingAgentRef.current = upgradingAgent;
  const lanProbeInFlightRef = useRef<boolean>(false);
  const lastAutoLanPromoteAtRef = useRef<number>(0);
  const autoLanPromoteFailsRef = useRef<number>(0);

  useEffect(() => {
    if (status === 'connected' && transport === 'LAN') {
      autoLanPromoteFailsRef.current = 0;
    }
  }, [status, transport]);

  const tryPromoteToLan = useCallback(async (forceResetBackoff = false) => {
    if (forceResetBackoff) {
      autoLanPromoteFailsRef.current = 0;
    }
    const readTransport = (): TransportKind | undefined => transportRef.current;
    if (tab.routeMode !== 'auto') return;
    if (statusRef.current !== 'connected') return;
    const initTransport = readTransport();
    if (!initTransport || initTransport === 'LAN') return;
    if (upgradingAgentRef.current) return;
    if (lanProbeInFlightRef.current) return;
    const cooldownMs = Math.min(30_000 * Math.pow(2, autoLanPromoteFailsRef.current), 240_000);
    if (!forceResetBackoff && Date.now() - lastAutoLanPromoteAtRef.current < cooldownMs) return;

    const port = tab.device.lan_port === 0 ? 0 : tab.device.lan_port || 17890;
    const lanIPs = port > 0 ? (tab.device.lan_ips || []).filter(Boolean) : [];
    if (lanIPs.length === 0 || !window.wangcontrol?.probeLanHost) return;

    lanProbeInFlightRef.current = true;
    try {
      for (const ip of lanIPs.slice(0, 2)) {
        const res = await window.wangcontrol.probeLanHost(ip, port, 850);
        if (res.reachable) {
          const latestTransport = readTransport();
          if (
            tab.routeMode === 'auto' &&
            statusRef.current === 'connected' &&
            latestTransport &&
            latestTransport !== 'LAN' &&
            !upgradingAgentRef.current &&
            (forceResetBackoff || Date.now() - lastAutoLanPromoteAtRef.current >= cooldownMs)
          ) {
            lastAutoLanPromoteAtRef.current = Date.now();
            autoLanPromoteFailsRef.current = Math.min(autoLanPromoteFailsRef.current + 1, 4);
            sessionRef.current?.reconnectNow();
          }
          return;
        }
      }
    } catch {
      // ignore probe errors
    } finally {
      lanProbeInFlightRef.current = false;
    }
  }, [tab.routeMode, tab.device.lan_ips, tab.device.lan_port]);

  useEffect(() => {
    let followUpTimer: number | null = null;
    const onNetChange = () => {
      sessionRef.current?.probeHealthNow();
      void tryPromoteToLan(true);
      if (followUpTimer !== null) window.clearTimeout(followUpTimer);
      followUpTimer = window.setTimeout(() => {
        followUpTimer = null;
        void tryPromoteToLan(true);
      }, 1800);
    };
    window.addEventListener('online', onNetChange);
    const unsubNet = window.wangcontrol?.onNetworkChanged?.(onNetChange);
    return () => {
      window.removeEventListener('online', onNetChange);
      unsubNet?.();
      if (followUpTimer !== null) window.clearTimeout(followUpTimer);
    };
  }, [tryPromoteToLan]);

  useEffect(() => {
    if (isLanReachable && tab.routeMode === 'auto' && status === 'connected' && transport && transport !== 'LAN') {
      void tryPromoteToLan();
    }
  }, [isLanReachable, tab.routeMode, status, transport, tryPromoteToLan]);

  useEffect(() => {
    if (tab.routeMode !== 'auto' || status !== 'connected' || !transport || transport === 'LAN') {
      return;
    }
    const port = tab.device.lan_port === 0 ? 0 : tab.device.lan_port || 17890;
    const hasLan = port > 0 && (tab.device.lan_ips || []).some(Boolean);
    if (!hasLan) return;
    const timer = window.setInterval(() => {
      void tryPromoteToLan();
    }, 6000);
    return () => window.clearInterval(timer);
  }, [tab.routeMode, status, transport, tab.device.lan_ips, tab.device.lan_port, tryPromoteToLan]);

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

  const syncRemoteRelays = useCallback(
    (
      relays: Array<{ url: string; secret: string }>,
      keepLoopback = true
    ): Promise<{ ok: boolean; message?: string; error?: string }> => {
      const sess = sessionRef.current;
      if (!sess) {
        return Promise.resolve({ ok: false, error: '当前未连接到远程主机' });
      }
      const reqId = `syncrelay-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      return new Promise((resolve) => {
        const timer = window.setTimeout(() => {
          pendingControlRef.current.delete(reqId);
          resolve({ ok: false, error: '等待远程主机响应超时，请稍后重试' });
        }, 10000);
        pendingControlRef.current.set(reqId, (resp) => {
          clearTimeout(timer);
          const rawErr = resp.error || '';
          const friendlyErr = rawErr.includes('unsupported control op')
            ? '被控端版本较旧，请先点顶部工具栏「升级」升至最新版后即可一键同步'
            : rawErr;
          resolve({ ok: resp.ok, message: resp.message, error: friendlyErr || undefined });
        });
        sess.requestSyncRelays(reqId, relays, keepLoopback);
      });
    },
    []
  );

  const fetchSysStats = useCallback((): Promise<{
    ok: boolean;
    stats?: SysStats;
    error?: string;
    unsupported?: boolean;
  }> => {
    const sess = sessionRef.current;
    if (!sess) {
      return Promise.resolve({ ok: false, error: '当前未连接到远程主机' });
    }
    const reqId = `sys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        pendingControlRef.current.delete(reqId);
        resolve({ ok: false, error: '获取系统状态超时' });
      }, 6000);
      pendingControlRef.current.set(reqId, (resp) => {
        clearTimeout(timer);
        const rawErr = resp.error || '';
        if (!resp.ok && rawErr.includes('unsupported control op')) {
          resolve({ ok: false, unsupported: true, error: rawErr });
          return;
        }
        if (resp.ok && resp.sys_stats?.net_interfaces) {
          setLatestNetInterfaces(resp.sys_stats.net_interfaces);
        }
        resolve({
          ok: Boolean(resp.ok && resp.sys_stats),
          stats: resp.sys_stats,
          error: rawErr || undefined,
        });
      });
      sess.requestSysStats(reqId);
    });
  }, []);

  const fetchTrafficReport = useCallback(
    (
      year?: number,
      iface?: string
    ): Promise<{
      ok: boolean;
      report?: SysTrafficReport;
      error?: string;
      unsupported?: boolean;
    }> => {
      const sess = sessionRef.current;
      if (!sess) {
        return Promise.resolve({ ok: false, error: '当前未连接到远程主机' });
      }
      const reqId = `trfr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      return new Promise((resolve) => {
        const timer = window.setTimeout(() => {
          pendingControlRef.current.delete(reqId);
          resolve({ ok: false, error: '获取流量报表超时' });
        }, 8000);
        pendingControlRef.current.set(reqId, (resp) => {
          clearTimeout(timer);
          const rawErr = resp.error || '';
          if (!resp.ok && rawErr.includes('unsupported control op')) {
            resolve({ ok: false, unsupported: true, error: rawErr });
            return;
          }
          resolve({
            ok: Boolean(resp.ok && resp.traffic_report),
            report: resp.traffic_report,
            error: rawErr || undefined,
          });
        });
        sess.requestTrafficReport(reqId, year, iface);
      });
    },
    []
  );

  const updateTrafficConfig = useCallback(
    (
      cfg: TrafficConfigUpdate
    ): Promise<{ ok: boolean; stats?: SysStats; error?: string }> => {
      const sess = sessionRef.current;
      if (!sess) {
        return Promise.resolve({ ok: false, error: '当前未连接到远程主机' });
      }
      const reqId = `trf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      return new Promise((resolve) => {
        const timer = window.setTimeout(() => {
          pendingControlRef.current.delete(reqId);
          resolve({ ok: false, error: '保存流量设置超时' });
        }, 8000);
        pendingControlRef.current.set(reqId, (resp) => {
          clearTimeout(timer);
          resolve({
            ok: Boolean(resp.ok),
            stats: resp.sys_stats,
            error: resp.error || undefined,
          });
        });
        sess.requestSetTrafficConfig(reqId, cfg);
      });
    },
    []
  );

  const upgradeRemoteAgent = useCallback(
    (repo: string, token: string, force = false): Promise<AgentUpgradeOutcome> => {
      const sess = sessionRef.current;
      if (!sess) {
        return Promise.resolve({ ok: false, error: '当前未连接到远程主机' });
      }
      const reqId = `bupg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const initialVer = normalizeVersion(hostVersionRef.current || deviceRef.current.version);
      return new Promise((resolve) => {
        const timer = window.setTimeout(() => {
          pendingControlRef.current.delete(reqId);
          if (pendingUpgradeRef.current?.reqId === reqId) {
            pendingUpgradeRef.current = null;
          }
          const latestVer = normalizeVersion(hostVersionRef.current);
          if (latestVer && initialVer && compareVersions(latestVer, initialVer) > 0) {
            resolve({
              ok: true,
              updated: true,
              restarting: false,
              version: latestVer,
              message: `已确认升级至 v${latestVer}`,
            });
            return;
          }
          resolve({ ok: false, error: '等待远程主机升级超时（150s）' });
        }, 150000);
        pendingUpgradeRef.current = { reqId, initialVer, timer, resolve };
        pendingControlRef.current.set(reqId, (resp) => {
          clearTimeout(timer);
          if (pendingUpgradeRef.current?.reqId === reqId) {
            pendingUpgradeRef.current = null;
          }
          resolve({
            ok: resp.ok,
            updated: resp.updated,
            restarting: resp.restarting,
            version: resp.version,
            message: resp.message,
            error: resp.error,
          });
        });
        sess.requestAgentUpgrade(repo, token, force, reqId);
      });
    },
    []
  );

  const renameRemoteDevice = useCallback(
    (newName: string): Promise<AgentRenameOutcome> => {
      const sess = sessionRef.current;
      if (!sess) {
        return Promise.resolve({ ok: false, error: '当前未连接到远程主机' });
      }
      const reqId = `ren-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      return new Promise((resolve) => {
        const timer = window.setTimeout(() => {
          pendingControlRef.current.delete(reqId);
          resolve({ ok: false, error: '等待远程主机响应超时，请稍后重试' });
        }, 10000);
        pendingControlRef.current.set(reqId, (resp) => {
          clearTimeout(timer);
          const rawErr = resp.error || '';
          if (!resp.ok && rawErr.includes('unsupported control op')) {
            resolve({
              ok: false,
              unsupported: true,
              error: '该主机被控端版本较旧，请先点顶部工具栏「升级」升至最新版后再远程改名',
            });
            return;
          }
          resolve({
            ok: resp.ok,
            deviceName: resp.device_name,
            message: resp.message,
            error: rawErr || undefined,
          });
        });
        sess.requestRenameDevice(reqId, newName);
      });
    },
    []
  );

  const uninstallRemoteAgent = useCallback((): Promise<AgentUninstallOutcome> => {
    const sess = sessionRef.current;
    if (!sess) {
      return Promise.resolve({ ok: false, error: '当前未连接到远程主机' });
    }
    const reqId = `uninst-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        pendingControlRef.current.delete(reqId);
        resolve({ ok: false, error: '等待远程主机卸载响应超时（15s）' });
      }, 15000);
      pendingControlRef.current.set(reqId, (resp) => {
        clearTimeout(timer);
        const rawErr = resp.error || '';
        if (!resp.ok && rawErr.includes('unsupported control op')) {
          resolve({
            ok: false,
            unsupported: true,
            error: '该主机被控端版本低于 v1.4.4，不支持远程一键卸载',
          });
          return;
        }
        resolve({
          ok: resp.ok,
          message: resp.message,
          error: rawErr || undefined,
        });
      });
      sess.requestSelfUninstall(reqId);
    });
  }, []);

  const inspectRemoteRelayEnv = useCallback((): Promise<RelayEnvInspectOutcome> => {
    const sess = sessionRef.current;
    if (!sess) {
      return Promise.resolve({ ok: false, error: '当前未连接到远程主机' });
    }
    const reqId = `env-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        pendingControlRef.current.delete(reqId);
        resolve({ ok: false, error: '检测本机证书环境超时' });
      }, 10000);
      pendingControlRef.current.set(reqId, (resp) => {
        clearTimeout(timer);
        const rawErr = resp.error || '';
        if (!resp.ok && rawErr.includes('unsupported control op')) {
          resolve({ ok: false, unsupported: true, error: rawErr });
          return;
        }
        resolve({
          ok: Boolean(resp.ok && resp.relay_env),
          env: resp.relay_env,
          error: rawErr || undefined,
        });
      });
      sess.requestInspectRelayEnv(reqId);
    });
  }, []);

  const switchRemoteRelayRole = useCallback(
    (opts: {
      action: 'promote' | 'demote';
      domain?: string;
      relayPort?: number;
      tlsPort?: number;
      relaySecret?: string;
      certPath?: string;
      keyPath?: string;
      fallbackRelays?: Array<{ url: string; secret: string }>;
      githubRepo?: string;
      githubToken?: string;
    }): Promise<RelayRoleSwitchOutcome> => {
      const sess = sessionRef.current;
      if (!sess) {
        return Promise.resolve({ ok: false, error: '当前未连接到远程主机' });
      }
      const reqId = `role-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const timeoutMs = opts.action === 'promote' ? 100000 : 25000;
      return new Promise((resolve) => {
        const timer = window.setTimeout(() => {
          pendingControlRef.current.delete(reqId);
          resolve({
            ok: false,
            error:
              opts.action === 'promote'
                ? '部署中转服务超时（100s），请检查网络或稍后重试'
                : '取消中转服务超时（25s），请稍后重试',
          });
        }, timeoutMs);
        pendingControlRef.current.set(reqId, (resp) => {
          clearTimeout(timer);
          const rawErr = resp.error || '';
          if (!resp.ok && rawErr.includes('unsupported control op')) {
            resolve({
              ok: false,
              unsupported: true,
              error: '该主机被控端版本较旧，请先在「偏好设置 → 软件更新」一键升级至 v1.0.2 后再切换中转角色',
            });
            return;
          }
          resolve({
            ok: resp.ok,
            relayUrl: resp.relay_url,
            relaySecret: resp.relay_secret,
            isRelayHost: resp.is_relay_host,
            tlsEnabled: resp.tls_enabled,
            relayCount: resp.relay_count,
            message: resp.message,
            error: rawErr || undefined,
          });
        });
        if (opts.action === 'promote') {
          sess.requestPromoteRelay(reqId, {
            domain: opts.domain,
            relayPort: opts.relayPort,
            tlsPort: opts.tlsPort,
            relaySecret: opts.relaySecret,
            certPath: opts.certPath,
            keyPath: opts.keyPath,
            githubRepo: opts.githubRepo,
            githubToken: opts.githubToken,
          });
        } else {
          sess.requestDemoteRelay(reqId, opts.fallbackRelays || []);
        }
      });
    },
    []
  );

  useEffect(() => {
    const devId = deviceRef.current.id;
    const tId = tab.tabId;
    if (status === 'connected') {
      onConnectionChange?.(
        devId,
        true,
        rotateRemoteSecret,
        syncRemoteRelays,
        tId,
        {
          transport,
          relayName: activeRelayName || undefined,
          relayUrl: activeRelayUrl || undefined,
        },
        upgradeRemoteAgent,
        renameRemoteDevice,
        switchRemoteRelayRole,
        inspectRemoteRelayEnv,
        uninstallRemoteAgent
      );
    } else {
      onConnectionChange?.(devId, false, null, null, tId, undefined, null, null, null, null, null);
    }
    return () => {
      onConnectionChange?.(devId, false, null, null, tId, undefined, null, null, null, null, null);
    };
  }, [
    status,
    tab.tabId,
    transport,
    activeRelayName,
    activeRelayUrl,
    onConnectionChange,
    rotateRemoteSecret,
    syncRemoteRelays,
    upgradeRemoteAgent,
    renameRemoteDevice,
    switchRemoteRelayRole,
    inspectRemoteRelayEnv,
    uninstallRemoteAgent,
  ]);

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
      if (confirmDisconnectTimerRef.current) clearTimeout(confirmDisconnectTimerRef.current);
    };
  }, []);

  // Sync streaming config whenever view, visibility, preset, codec, or display changes
  useEffect(() => {
    if (status !== 'connected' || !sessionRef.current) return;
    const p = PRESETS[preset];
    const shouldPause = isHeadlessHost || !visible || tab.activeView !== 'desktop';
    const canH264 = Boolean(hostInfo?.h264_available) && WebCodecsH264Decoder.isSupported();
    const canHEVC = Boolean(hostInfo?.hevc_available) && clientHEVCSupported;
    const useHEVC = videoCodec === 'hevc' && canHEVC;
    const useH264 = (videoCodec === 'h264' || (videoCodec === 'hevc' && !canHEVC)) && canH264;
    const dispW = hostInfo?.displays?.[displayIdx]?.width || 0;
    let effectiveScale = 1.0;
    if (p.maxWidth > 0 && dispW > p.maxWidth) {
      effectiveScale = Math.max(0.45, Math.min(1.0, p.maxWidth / dispW));
    }
    // Reset decoder cleanly on preset/display/codec transitions so software-fallback or stale refs never linger.
    h264DecoderRef.current?.reset();
    const effectiveAudio =
      !isHeadlessHost && visible && audioEnabledRef.current && Boolean(hostInfo?.audio_available);
    const cfgPayload = {
      display_index: displayIdx,
      quality: p.quality,
      max_fps: p.max_fps,
      scale: effectiveScale,
      pause_video: shouldPause,
      request_keyframe: !shouldPause,
      prefer_h264: useH264 || useHEVC,
      prefer_hevc: useHEVC,
      bitrate_kbps: p.bitrate_kbps,
      audio_enabled: effectiveAudio,
      prefer_audio_aac: clientAACSupportedRef.current && Boolean(hostInfo?.audio_aac),
      mute_remote_audio: effectiveAudio && muteRemoteAudioRef.current && Boolean(hostInfo?.audio_mute_remote),
    };
    lastStreamCfgRef.current = cfgPayload;
    setAbrState(null);
    sessionRef.current.sendConfig(cfgPayload);
  }, [
    status,
    visible,
    isHeadlessHost,
    tab.activeView,
    preset,
    displayIdx,
    videoCodec,
    clientHEVCSupported,
    hostInfo?.h264_available,
    hostInfo?.hevc_available,
    hostInfo?.audio_available,
    hostInfo?.audio_aac,
    hostInfo?.audio_mute_remote,
    hostInfo?.displays,
  ]);

  // Probe WebCodecs AAC-LC support once and manage RemoteAudioPlayer lifecycle cleanly
  useEffect(() => {
    let alive = true;
    void RemoteAudioPlayer.isAACSupported().then((ok) => {
      if (alive) setClientAACSupported(ok);
    });
    const player = new RemoteAudioPlayer(() => {
      // Runtime AudioDecoder AAC fallback -> tell agent to switch seamlessly to IMA-ADPCM
      setClientAACSupported(false);
    });
    player.setVolume(audioVolume);
    player.setMuted(true);
    audioPlayerRef.current = player;
    return () => {
      alive = false;
      player.dispose();
      audioPlayerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Adjust audio jitter buffer target dynamically for LAN (~45ms) vs WAN/Relay (~95ms)
  useEffect(() => {
    audioPlayerRef.current?.setNetworkProfile(transport === 'LAN');
  }, [transport]);

  // Sync local playback gain immediately without interrupting remote stream
  useEffect(() => {
    audioPlayerRef.current?.setVolume(audioVolume);
    try {
      localStorage.setItem('wangcontrol_audio_volume', String(audioVolume));
    } catch {
      // ignore storage quota errors
    }
  }, [audioVolume]);

  useEffect(() => {
    try {
      localStorage.setItem('wangcontrol_audio_mute_remote', muteRemoteAudio ? '1' : '0');
    } catch {
      // ignore storage quota errors
    }
  }, [muteRemoteAudio]);

  // Independent zero-flicker audio stream sync:
  // - Only captures & plays audio when THIS tab is active (visible === true) and user unmuted it
  // - Switching tabs or toggling audio NEVER resets the video decoder!
  const effectiveAudioActive =
    status === 'connected' && !isHeadlessHost && Boolean(hostInfo?.audio_available) && audioEnabled && visible;

  useEffect(() => {
    const player = audioPlayerRef.current;
    if (effectiveAudioActive) {
      player?.setMuted(false);
      void player?.start();
    } else {
      player?.setMuted(true);
      setActiveAudioCodec(null);
    }

    if (status !== 'connected' || !sessionRef.current || !lastStreamCfgRef.current) return;
    const nextCfg = {
      ...lastStreamCfgRef.current,
      request_keyframe: false,
      audio_enabled: effectiveAudioActive,
      prefer_audio_aac: clientAACSupported && Boolean(hostInfo?.audio_aac),
      mute_remote_audio: effectiveAudioActive && muteRemoteAudio && Boolean(hostInfo?.audio_mute_remote),
    };
    const prev = lastStreamCfgRef.current;
    if (
      prev.audio_enabled !== nextCfg.audio_enabled ||
      prev.prefer_audio_aac !== nextCfg.prefer_audio_aac ||
      prev.mute_remote_audio !== nextCfg.mute_remote_audio
    ) {
      lastStreamCfgRef.current = nextCfg;
      sessionRef.current.sendConfig(nextCfg);
    }
  }, [
    effectiveAudioActive,
    status,
    clientAACSupported,
    muteRemoteAudio,
    hostInfo?.audio_aac,
    hostInfo?.audio_mute_remote,
  ]);

  useEffect(() => {
    if (!effectiveAudioActive) {
      setAudioStreamReceiving(false);
      return;
    }
    const timer = window.setInterval(() => {
      if (lastAudioRxAtRef.current > 0 && Date.now() - lastAudioRxAtRef.current > 1500) {
        setAudioStreamReceiving(false);
      }
    }, 800);
    return () => window.clearInterval(timer);
  }, [effectiveAudioActive]);

  // Close lightweight audio popover on outside click / Escape
  useEffect(() => {
    if (!showAudioMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (audioMenuRef.current?.contains(t) || audioBtnRef.current?.contains(t)) return;
      setShowAudioMenu(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowAudioMenu(false);
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [showAudioMenu]);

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

  const queryRemoteDisplayScale = useCallback((dispIndex: number) => {
    const sess = sessionRef.current;
    if (!sess) return;
    const reqId = `dpi-get-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const timer = window.setTimeout(() => {
      pendingControlRef.current.delete(reqId);
    }, 5000);
    pendingControlRef.current.set(reqId, (resp) => {
      clearTimeout(timer);
      if (resp.ok && resp.scale_percent && resp.scale_percent > 0) {
        setWinScalePct(resp.scale_percent);
        if (resp.recommended_scale) setWinRecScalePct(resp.recommended_scale);
        if (resp.available_scales && resp.available_scales.length > 0) {
          setWinAvailScales(resp.available_scales);
        }
      }
    });
    sess.requestGetDisplayScale(reqId, dispIndex);
  }, []);

  const handleSelectDisplayScale = (pct: number) => {
    const sess = sessionRef.current;
    if (!sess || status !== 'connected' || applyingScale) return;
    setShowScaleMenu(false);
    if (pct === winScalePct) {
      refocusDesktop();
      return;
    }
    setApplyingScale(true);
    const reqId = `dpi-set-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const timer = window.setTimeout(() => {
      pendingControlRef.current.delete(reqId);
      setApplyingScale(false);
      showTimedDropToast({ kind: 'error', title: '切换系统缩放超时，请重试' }, 3000);
    }, 6000);
    pendingControlRef.current.set(reqId, (resp) => {
      clearTimeout(timer);
      setApplyingScale(false);
      if (resp.ok) {
        if (resp.scale_percent && resp.scale_percent > 0) setWinScalePct(resp.scale_percent);
        if (resp.recommended_scale) setWinRecScalePct(resp.recommended_scale);
        if (resp.available_scales && resp.available_scales.length > 0) {
          setWinAvailScales(resp.available_scales);
        }
        showTimedDropToast(
          {
            kind: 'done',
            title: resp.message || `Windows 显示缩放已切换为 ${pct}%`,
          },
          2200
        );
      } else {
        showTimedDropToast(
          {
            kind: 'error',
            title: '调节系统显示缩放失败',
            detail: resp.error || '请确认被控端已更新至最新版',
          },
          4200
        );
      }
      refocusDesktop();
    });
    sess.requestSetDisplayScale(reqId, displayIdx, pct);
  };

  // Refresh live Windows display DPI when switching monitors
  useEffect(() => {
    if (status !== 'connected') return;
    const isWin = (hostInfo?.os || tab.device.os || '').toLowerCase() === 'windows';
    if (!isWin) return;
    queryRemoteDisplayScale(displayIdx);
  }, [status, displayIdx, hostInfo?.os, tab.device.os, queryRemoteDisplayScale]);

  // Close display scale popover on outside click / Escape
  useEffect(() => {
    if (!showScaleMenu) return;
    const onMouseDown = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (scaleMenuRef.current?.contains(t) || scaleBtnRef.current?.contains(t)) return;
      setShowScaleMenu(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowScaleMenu(false);
    };
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [showScaleMenu]);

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
    lastMouseNormRef.current = { x, y, onCanvas: true };
    sessionRef.current.sendInput({ kind: 'mouse_move', x, y });
  };

  const anchorImeBridgeToClick = (clientX: number, clientY: number) => {
    const vp = viewportRef.current;
    const ime = imeInputRef.current;
    if (!vp) return;
    const rect = vp.getBoundingClientRect();
    const relX = Math.max(12, Math.min(Math.max(12, rect.width - 180), Math.round(clientX - rect.left)));
    const relY = Math.max(12, Math.min(Math.max(12, rect.height - 64), Math.round(clientY - rect.top - 12)));
    setImeAnchor({ x: relX, y: relY });
    if (ime) {
      ime.style.left = `${relX}px`;
      ime.style.top = `${relY}px`;
    }
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    e.preventDefault();
    if (imeModeRef.current === 'local') {
      // Anchor hidden Mac IME bridge right where the user clicked so the Chinese IME pre-edit pill
      // and candidate window pop up right next to the target input box!
      anchorImeBridgeToClick(e.clientX, e.clientY);
      imeInputRef.current?.focus({ preventScroll: true });
      try {
        imeInputRef.current?.setSelectionRange(0, 0);
      } catch {
        // ignore
      }
    } else {
      // Remote IME passthrough: focus non-editable viewport so macOS local IME never hijacks keystrokes
      // and Windows/Linux native IME (including Shift toggle + native pre-edit text) works 100% natively!
      composingRef.current = false;
      setImePreedit('');
      viewportRef.current?.focus({ preventScroll: true });
    }
    if (status !== 'connected' || !sessionRef.current) return;
    void syncLocalClipboardToRemote(false);
    const { x, y } = computeNormalizedCoords(e);
    lastMouseNormRef.current = { x, y, onCanvas: true };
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

  const isBareImeToggleKey = (code: string) =>
    code === 'ShiftLeft' || code === 'ShiftRight' || code === 'CapsLock';

  const isPureModifierCode = (code: string) =>
    code === 'ShiftLeft' ||
    code === 'ShiftRight' ||
    code === 'ControlLeft' ||
    code === 'ControlRight' ||
    code === 'AltLeft' ||
    code === 'AltRight' ||
    code === 'MetaLeft' ||
    code === 'MetaRight';

  const handleKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (dropConflictRef.current) return;
    if (tab.activeView !== 'desktop' || status !== 'connected' || !sessionRef.current) return;
    // Allow local Mac IME composition (Chinese/Japanese) to complete naturally without leaking pinyin keys!
    if (
      imeModeRef.current === 'local' &&
      (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229 || e.key === 'Process')
    ) {
      return;
    }
    // Never preventDefault on bare Shift / CapsLock so macOS & third-party IMEs (WeType/Sogou/Rime)
    // can freely observe Shift/CapsLock toggles without Electron swallowing them!
    if (!isBareImeToggleKey(e.code)) {
      e.preventDefault();
    }
    e.stopPropagation();
    // Skip redundant OS auto-repeat events on pure modifier keys so remote IMEs don't misread Shift holds
    if (e.repeat && isPureModifierCode(e.code)) {
      return;
    }
    const mappedCode = mapKeyboardCode(e.code, isMac, keymapMode, isMacHost);
    const mods = {
      ctrl: e.ctrlKey,
      alt: e.altKey,
      shift: e.shiftKey,
      meta: e.metaKey,
    };

    // On Cmd+V / Ctrl+V:
    // 1. If local OS clipboard holds genuine local files (and NOT files just pulled from this remote host),
    //    intercept paste and upload directly to the remote Explorer folder / Desktop (with conflict prompt!).
    // 2. Otherwise ensure the latest local screenshot/text is synced before forwarding paste to the remote host.
    if (e.code === 'KeyV' && (e.metaKey || e.ctrlKey) && !e.repeat) {
      const sess = sessionRef.current;
      pendingPasteSyncRef.current = true;
      void (async () => {
        try {
          const localFiles = await window.wangcontrol?.readClipboardFiles?.();
          if (localFiles && localFiles.length > 0) {
            const normLocal = (p: string) =>
              window.wangcontrol?.platform === 'linux' ? p : p.toLowerCase();
            const isFromThisRemote =
              lastRemoteClipStagedPathsRef.current.size > 0 &&
              localFiles.every((p) => lastRemoteClipStagedPathsRef.current.has(normLocal(p)));
            if (!isFromThisRemote) {
              pendingPasteSyncRef.current = false;
              void handleLocalFilePasteToRemote(localFiles);
              return;
            }
          }
        } catch {
          // fall through to standard clipboard paste
        }
        const pushed = await syncLocalClipboardToRemote(false);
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
      })();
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
    if (
      imeModeRef.current === 'local' &&
      (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229 || e.key === 'Process')
    ) {
      return;
    }
    if (!isBareImeToggleKey(e.code)) {
      e.preventDefault();
    }
    e.stopPropagation();
    const mappedCode = mapKeyboardCode(e.code, isMac, keymapMode, isMacHost);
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

  const refocusDesktop = (modeOverride?: ImeBridgeMode) => {
    if (tab.activeView === 'desktop') {
      const targetMode = modeOverride ?? imeModeRef.current;
      window.setTimeout(() => {
        if (targetMode === 'local') {
          imeInputRef.current?.focus({ preventScroll: true });
        } else {
          viewportRef.current?.focus({ preventScroll: true });
        }
      }, 20);
    }
  };

  const handlePushClipboard = async () => {
    try {
      const localFiles = await window.wangcontrol?.readClipboardFiles?.();
      if (localFiles && localFiles.length > 0) {
        const normLocal = (p: string) =>
          window.wangcontrol?.platform === 'linux' ? p : p.toLowerCase();
        const isFromThisRemote =
          lastRemoteClipStagedPathsRef.current.size > 0 &&
          localFiles.every((p) => lastRemoteClipStagedPathsRef.current.has(normLocal(p)));
        if (!isFromThisRemote) {
          refocusDesktop();
          void handleLocalFilePasteToRemote(localFiles);
          return;
        }
      }
    } catch {
      // fall through
    }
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

  useEffect(() => {
    if (transport !== 'LAN' || !window.wangcontrol?.getLanMedium) {
      setLocalLanInfo(null);
      return;
    }
    let cancelled = false;
    void window.wangcontrol
      .getLanMedium(tab.device.lan_ips?.[0])
      .then((info) => {
        if (!cancelled && info) setLocalLanInfo(info);
      })
      .catch(() => {
        // ignore
      });
    return () => {
      cancelled = true;
    };
  }, [transport, status, tab.device.lan_ips]);

  const handlePingNow = async () => {
    const sess = sessionRef.current;
    if (!sess || status !== 'connected' || probingPing) return;
    setProbingPing(true);
    refocusDesktop();
    if (transport === 'LAN' && window.wangcontrol?.getLanMedium) {
      void window.wangcontrol
        .getLanMedium(tab.device.lan_ips?.[0])
        .then((info) => {
          if (info) setLocalLanInfo(info);
        })
        .catch(() => {});
    }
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
          : activeRelayName
          ? `中转 VPS (${activeRelayName})`
          : '中转 VPS';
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
    if (!showUpgradeConfirm || !window.wangcontrol?.checkUpdate) return;
    let cancelled = false;
    setCheckingLatestRelease(true);
    void window.wangcontrol
      .checkUpdate({
        repo: settings.githubRepo || 'wwintj/wangcontrol',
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
        detail: '正在下载最新版本并替换系统服务',
      },
      0
    );
    sessionRef.current.requestAgentUpgrade(
      settings.githubRepo || 'wwintj/wangcontrol',
      settings.githubToken || '',
      force
    );
  };

  const toggleFullscreen = () => {
    // Prefer native Electron BrowserWindow fullscreen on macOS/Windows:
    // avoids HTML5 element.requestFullscreen() bugs where macOS hiddenInset overlays block top-right buttons & <select> menus!
    if (window.wangcontrol?.toggleFullscreen) {
      void window.wangcontrol.toggleFullscreen();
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
      kind: 'uploading' | 'downloading' | 'done' | 'error';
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
      revealPath?: string;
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

  const uploadExpandedBatchToRemote = async (
    batch: ExpandedUploadBatch,
    dropX: number,
    dropY: number,
    onCanvas: boolean,
    errorTitle: string
  ) => {
    if (!sessionRef.current) return;
    const { files, mkdirDirs, totalBytes } = batch;
    if (files.length === 0 && mkdirDirs.length === 0) {
      if (batch.skippedUnreadable > 0) {
        showTimedDropToast(
          {
            kind: 'error',
            title: '无法读取待复制的内容',
            detail: `${batch.skippedUnreadable} 个条目无权限或已失效`,
          },
          4500
        );
      }
      return;
    }

    showTimedDropToast({
      kind: 'uploading',
      isTransfer: true,
      title: '正在识别目标文件夹',
      fileIndex: files.length > 0 ? 1 : 0,
      fileCount: files.length,
      doneBytes: 0,
      totalBytes,
      speed: '准备中',
      eta: '计算中...',
      detail: files[0]?.displayPath || batch.topLevelFolders[0] || '',
      pct: 0,
    });

    const target = await resolveDropTarget(dropX, dropY, onCanvas);
    if (dropAbortRef.current) return;
    const targetDir = target.path;
    const targetLabel =
      target.kind === 'folder' ? `文件夹「${folderBaseName(targetDir)}」` : '远程桌面';
    const remoteOsKind = (hostInfo?.os || tab.device.os || '').toLowerCase();
    const isWin = remoteOsKind === 'windows' || targetDir.includes('\\');
    const caseInsensitive = isWin || remoteOsKind === 'darwin';
    const useBin = supportsBinaryUpload(hostInfo?.agent_version);

    const plan = await resolveUploadConflicts({
      batch,
      targetDir,
      hostLabel: tab.device.name,
      isWindows: isWin,
      caseInsensitive,
      sendFileReqTracked: sendDropFileReq,
      shouldAbort: () => dropAbortRef.current,
      promptConflict: (data) =>
        new Promise<FileConflictDecision>((resolve) => {
          if (dropToastTimerRef.current) {
            clearTimeout(dropToastTimerRef.current);
            dropToastTimerRef.current = null;
          }
          setDropToast(null);
          if (document.activeElement instanceof HTMLElement) {
            document.activeElement.blur();
          }
          dropConflictResolverRef.current = resolve;
          setDropConflict(data);
        }),
    });

    if (plan.cancelled || dropAbortRef.current) {
      showTimedDropToast(
        {
          kind: 'error',
          title: '已取消文件复制',
          detail: '未覆盖或修改远程主机上的已有文件',
        },
        2800
      );
      return;
    }

    const uploadFilesList = plan.files;
    const uploadMkdirDirs = plan.mkdirDirs;
    const effectiveTotalBytes = plan.totalBytes;

    if (uploadFilesList.length === 0 && uploadMkdirDirs.length === 0) {
      showTimedDropToast(
        {
          kind: 'done',
          title: `已跳过 ${plan.skippedCount} 个同名文件`,
          detail: `${targetDir}（未修改已有文件）`,
        },
        3500
      );
      return;
    }

    const startedAt = performance.now();
    let completedBytes = 0;
    let uploaded = 0;
    let lastPaintAt = 0;

    for (let d = 0; d < uploadMkdirDirs.length; d++) {
      if (dropAbortRef.current) break;
      const destDir = joinRemoteRelativePath(targetDir, uploadMkdirDirs[d], isWin);
      const mkResp = await sendDropFileReq({ op: 'mkdir', path: destDir }, 30000);
      if (!mkResp.ok) {
        throw new Error(mkResp.error || `无法创建远程目录 ${uploadMkdirDirs[d].join('/')}`);
      }
    }

    for (let i = 0; i < uploadFilesList.length; i++) {
      if (dropAbortRef.current) break;
      const entry = uploadFilesList[i];
      const { file } = entry.item;
      const destPath = entry.remotePath;
      const displayPath = entry.finalDisplayPath;
      const tid = `d${Date.now().toString(36)}-${i}`;

      const startPct =
        effectiveTotalBytes > 0
          ? Math.min(99, Math.round((completedBytes / effectiveTotalBytes) * 100))
          : Math.round((i / uploadFilesList.length) * 100);
      const startElapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
      const curSpeedNum = completedBytes > 0 ? completedBytes / startElapsed : 0;

      showTimedDropToast({
        kind: 'uploading',
        isTransfer: true,
        title: `复制到${targetLabel}`,
        fileIndex: i + 1,
        fileCount: uploadFilesList.length,
        doneBytes: completedBytes,
        totalBytes: effectiveTotalBytes,
        speed: curSpeedNum > 0 ? formatSpeed(curSpeedNum) : '准备中',
        eta: curSpeedNum > 0 ? formatETA(effectiveTotalBytes - completedBytes, curSpeedNum) : '计算中...',
        detail: displayPath,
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
            effectiveTotalBytes > 0
              ? Math.min(100, Math.round((overallDone / effectiveTotalBytes) * 100))
              : Math.round(((i + 1) / uploadFilesList.length) * 100);
          const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
          const bytesPerSec = overallDone / elapsedSec;
          showTimedDropToast({
            kind: 'uploading',
            isTransfer: true,
            title: `复制到${targetLabel}`,
            fileIndex: i + 1,
            fileCount: uploadFilesList.length,
            doneBytes: overallDone,
            totalBytes: effectiveTotalBytes,
            speed: formatSpeed(bytesPerSec),
            eta: formatETA(effectiveTotalBytes - overallDone, bytesPerSec),
            detail: displayPath,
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
          fileCount: uploadFilesList.length,
          doneBytes: completedBytes,
          totalBytes: effectiveTotalBytes,
          speed: '已停止',
          eta: `已完成 ${uploaded}/${uploadFilesList.length} 个`,
          detail: targetDir,
        },
        3500
      );
      return;
    }

    const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
    const avgSpeed = effectiveTotalBytes > 0 ? formatSpeed(effectiveTotalBytes / elapsedSec) : '完成';
    const summary =
      buildBatchDoneSummary(batch, uploaded, `复制到${targetLabel}`) +
      formatConflictResolutionSummary(plan);
    const doneDetail =
      batch.topLevelFolders.length > 0 && uploaded > 0
        ? `共 ${uploaded} 个文件 → ${targetDir}`
        : uploaded === 1
        ? `${uploadFilesList[0].finalDisplayPath} → ${targetDir}`
        : targetDir;
    showTimedDropToast(
      {
        kind: 'done',
        isTransfer: true,
        title: summary,
        fileIndex: uploaded,
        fileCount: uploaded,
        doneBytes: effectiveTotalBytes,
        totalBytes: effectiveTotalBytes,
        speed: effectiveTotalBytes > 0 ? `均速 ${avgSpeed}` : '目录已创建',
        eta: `耗时 ${elapsedSec.toFixed(1)}s`,
        detail: doneDetail,
        pct: 100,
      },
      5200
    );
    void errorTitle;
  };

  const handleLocalFilePasteToRemote = async (localPaths: string[]) => {
    if (status !== 'connected' || !sessionRef.current || !window.wangcontrol?.localExpandPaths) return;
    if (dropBusyRef.current) {
      showTimedDropToast(
        {
          kind: 'error',
          title: '当前有文件传输正在进行中',
          detail: '请先完成或取消当前传输后再粘贴文件',
        },
        3000
      );
      return;
    }
    dropBusyRef.current = true;
    dropAbortRef.current = false;
    try {
      const expanded = await window.wangcontrol.localExpandPaths(localPaths);
      const batch = buildUploadBatchFromLocalPaths(expanded);
      const pos = lastMouseNormRef.current;
      await uploadExpandedBatchToRemote(batch, pos.x, pos.y, pos.onCanvas, '粘贴复制文件失败');
    } catch (err) {
      showTimedDropToast(
        {
          kind: 'error',
          isTransfer: true,
          title: '粘贴复制文件失败',
          detail: err instanceof Error ? err.message : String(err),
        },
        6000
      );
    } finally {
      dropBusyRef.current = false;
    }
  };

  const pullRemoteClipFiles = async (files: ClipboardFileRef[], targetMode: 'clipboard' | 'folder') => {
    if (!sessionRef.current || files.length === 0) return;
    if (dropBusyRef.current) {
      showTimedDropToast(
        {
          kind: 'error',
          title: '当前有文件传输正在进行中',
          detail: '请先完成或取消当前传输后再拉取远程文件',
        },
        3000
      );
      return;
    }

    let targetDir = '';
    if (targetMode === 'folder') {
      const picked = await window.wangcontrol?.dlPickDir?.('选择保存远程文件的文件夹');
      if (!picked?.ok || !picked.dirPath) return;
      targetDir = picked.dirPath;
    } else {
      const cacheRes = await window.wangcontrol?.clipCacheBegin?.();
      if (!cacheRes?.ok || !cacheRes.dirPath) {
        showTimedDropToast(
          {
            kind: 'error',
            title: '无法创建本机剪贴板暂存目录',
            detail: cacheRes?.error || '未知错误',
          },
          5000
        );
        return;
      }
      targetDir = cacheRes.dirPath;
    }

    if (remoteClipCardTimerRef.current) {
      clearTimeout(remoteClipCardTimerRef.current);
      remoteClipCardTimerRef.current = null;
    }
    setRemoteClipCard(null);
    dropBusyRef.current = true;
    dropAbortRef.current = false;

    const actionTitle = targetMode === 'clipboard' ? '正在复制到本机剪贴板' : '正在保存到本机文件夹';
    const firstLabel =
      files.length === 1 ? files[0].name : `${files[0].name} 等 ${files.length} 项`;
    showTimedDropToast({
      kind: 'downloading',
      isTransfer: true,
      title: actionTitle,
      fileIndex: 1,
      fileCount: Math.max(1, files.length),
      doneBytes: 0,
      totalBytes: files.reduce((a, f) => a + (f.size || 0), 0),
      speed: '准备中',
      eta: '计算中...',
      detail: firstLabel,
      pct: 0,
    });

    const startedAt = performance.now();
    try {
      const res = await downloadRemoteTreeToDir({
        session: sessionRef.current,
        remotePaths: files.map((f) => f.path),
        targetDir,
        agentVersion: hostInfo?.agent_version,
        checkConflicts: targetMode === 'folder',
        shouldAbort: () => dropAbortRef.current,
        sendFileReqTracked: sendDropFileReq,
        registerFileResp: registerFileListener,
        registerFileDownloadBin,
        promptConflict:
          targetMode === 'folder'
            ? (data) =>
                new Promise<FileConflictDecision>((resolve) => {
                  if (dropToastTimerRef.current) {
                    clearTimeout(dropToastTimerRef.current);
                    dropToastTimerRef.current = null;
                  }
                  setDropToast(null);
                  if (document.activeElement instanceof HTMLElement) {
                    document.activeElement.blur();
                  }
                  dropConflictResolverRef.current = resolve;
                  setDropConflict(data);
                })
            : undefined,
        onProgress: (p) => {
          const pct =
            p.totalBytes > 0
              ? Math.min(99, Math.round((p.doneBytes / p.totalBytes) * 100))
              : Math.min(99, Math.round((p.fileIndex / Math.max(1, p.fileCount)) * 100));
          showTimedDropToast({
            kind: 'downloading',
            isTransfer: true,
            title: actionTitle,
            fileIndex: p.fileIndex,
            fileCount: p.fileCount,
            doneBytes: p.doneBytes,
            totalBytes: p.totalBytes,
            speed: formatSpeed(p.speedBps),
            eta: formatETA(p.totalBytes - p.doneBytes, p.speedBps),
            detail: p.currentName,
            pct,
          });
        },
      });

      if (res.cancelled || dropAbortRef.current) {
        showTimedDropToast(
          {
            kind: 'error',
            isTransfer: true,
            title: '已取消拉取远程文件',
            speed: '已停止',
            eta: '',
            detail: firstLabel,
          },
          3000
        );
        return;
      }

      if (targetMode === 'clipboard') {
        if (res.topLocalPaths.length === 0) {
          showTimedDropToast(
            {
              kind: 'error',
              title: '远程复制的项目已失效或无读取权限',
              detail: firstLabel,
            },
            4500
          );
          return;
        }
        const normLocal = (p: string) =>
          window.wangcontrol?.platform === 'linux' ? p : p.toLowerCase();
        lastRemoteClipStagedPathsRef.current = new Set(res.topLocalPaths.map(normLocal));
        const wr = await window.wangcontrol?.writeClipboardFiles?.(res.topLocalPaths);
        if (!wr?.ok) {
          showTimedDropToast(
            {
              kind: 'error',
              title: '写入本机文件剪贴板失败',
              detail: wr?.error || '未知错误',
            },
            5000
          );
          return;
        }
        if (dropToastTimerRef.current) {
          clearTimeout(dropToastTimerRef.current);
          dropToastTimerRef.current = null;
        }
        setDropToast(null);
        setRemoteClipCard({
          mode: 'ready',
          files,
          totalBytes: res.totalBytes,
          totalFiles: Math.max(res.downloadedFiles, res.topLocalPaths.length),
          stagedPaths: res.topLocalPaths,
        });
        remoteClipCardTimerRef.current = window.setTimeout(() => {
          setRemoteClipCard((cur) => (cur?.mode === 'ready' ? null : cur));
          remoteClipCardTimerRef.current = null;
        }, 7000);
        return;
      }

      // Saved to user-chosen local folder
      const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
      const avgSpeed = res.totalBytes > 0 ? formatSpeed(res.totalBytes / elapsedSec) : '完成';
      const summaryName =
        res.topNames.length === 1
          ? `已保存「${res.topNames[0]}」到本地`
          : `已保存 ${res.topNames.length} 项到本地`;
      const extraParts: string[] = [];
      if (res.overwrittenCount > 0) extraParts.push(`覆盖 ${res.overwrittenCount} 个`);
      if (res.renamedCount > 0) extraParts.push(`保留副本 ${res.renamedCount} 个`);
      if (res.skippedCount > 0) extraParts.push(`跳过 ${res.skippedCount} 个`);
      showTimedDropToast(
        {
          kind: 'done',
          isTransfer: true,
          title: summaryName + (extraParts.length > 0 ? `（${extraParts.join('，')}）` : ''),
          fileIndex: res.downloadedFiles,
          fileCount: res.downloadedFiles,
          doneBytes: res.totalBytes,
          totalBytes: res.totalBytes,
          speed: res.totalBytes > 0 ? `均速 ${avgSpeed}` : '已完成',
          eta: `耗时 ${elapsedSec.toFixed(1)}s`,
          detail: targetDir,
          pct: 100,
          revealPath: res.topLocalPaths[0] || targetDir,
        },
        6500
      );
    } catch (err) {
      showTimedDropToast(
        {
          kind: 'error',
          isTransfer: true,
          title: '复制远程文件失败',
          detail: err instanceof Error ? err.message : String(err),
        },
        6000
      );
    } finally {
      dropBusyRef.current = false;
    }
  };
  pullRemoteClipFilesRef.current = pullRemoteClipFiles;

  const handleDesktopDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setDragOverDesktop(false);
    if (status !== 'connected' || !sessionRef.current) return;
    if (dropBusyRef.current) {
      showTimedDropToast(
        {
          kind: 'error',
          title: '当前有文件传输正在进行中',
          detail: '请先完成或取消当前传输后再拖入新文件',
        },
        3000
      );
      return;
    }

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

    // Capture dropped FileSystemEntry handles SYNCHRONOUSLY before any await!
    const captured = captureDroppedPayload(e.dataTransfer);
    if (captured.entries.length === 0 && captured.fallbackFiles.length === 0) {
      return;
    }

    dropBusyRef.current = true;
    try {
      dropAbortRef.current = false;
      if (captured.hasDirectory) {
        showTimedDropToast({
          kind: 'uploading',
          isTransfer: true,
          title: '正在扫描文件夹内容',
          doneBytes: 0,
          totalBytes: 0,
          speed: '扫描中',
          eta: '计算中...',
          detail: captured.topLevelNames[0] || '正在读取目录结构...',
          pct: 0,
        });
      }

      const batch = await expandDroppedPayload(captured, {
        shouldAbort: () => dropAbortRef.current,
        onProgress: captured.hasDirectory
          ? (foundFiles, foundFolders) => {
              showTimedDropToast({
                kind: 'uploading',
                isTransfer: true,
                title: '正在扫描文件夹内容',
                doneBytes: 0,
                totalBytes: 0,
                speed: '扫描中',
                eta: `${foundFolders} 个目录`,
                detail: `已发现 ${foundFiles} 个文件`,
                pct: 0,
              });
            }
          : undefined,
      });

      if (dropAbortRef.current) {
        showTimedDropToast(
          {
            kind: 'error',
            isTransfer: true,
            title: '已取消文件复制',
            speed: '已停止',
            eta: '',
            detail: '扫描目录已中止',
          },
          3000
        );
        return;
      }

      await uploadExpandedBatchToRemote(batch, dropX, dropY, onCanvas, '拖拽复制文件失败');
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
    } finally {
      dropBusyRef.current = false;
    }
  };

  const isWinlogon = hostInfo?.desktop_status?.toLowerCase().includes('winlogon');
  const fsBarOpen = !isFloatingFs || fullscreenBarPinned || fsHover || fsFocusWithin || showScaleMenu || showAudioMenu;
  const transportShort =
    transport === 'LAN'
      ? 'LAN'
      : transport === 'Direct'
      ? '直连'
      : transport === 'IPv6'
      ? 'IPv6'
      : transport === 'P2P'
      ? 'P2P'
      : '中转';

  const effectiveLatest = normalizeVersion(modalLatestRelease || latestReleaseVersion);
  const currentAgentVer = normalizeVersion(hostInfo?.agent_version || tab.device.version);
  const currentClientVer = normalizeVersion(appVersion);
  const agentCompareRef = effectiveLatest || currentClientVer;
  const agentNeedsUpgrade = Boolean(currentAgentVer && agentCompareRef && isVersionOlder(currentAgentVer, agentCompareRef));
  const agentUpToDate = Boolean(currentAgentVer && effectiveLatest && !isVersionOlder(currentAgentVer, effectiveLatest));
  const clientNeedsUpgrade = Boolean(currentClientVer && effectiveLatest && isVersionOlder(currentClientVer, effectiveLatest));

  useEffect(() => {
    if (isMacHost && !userToggledKeymapRef.current) {
      setKeymapMode(isMac ? 'raw' : 'cmd-to-ctrl');
    }
  }, [isMacHost, isMac]);
  const scaleLabel = winScalePct > 0 ? `${winScalePct}%` : '缩放';

  const toggleScaleMenu = () => {
    if (showScaleMenu) {
      setShowScaleMenu(false);
      return;
    }
    setShowAudioMenu(false);
    const rect = scaleBtnRef.current?.getBoundingClientRect();
    if (rect) {
      const menuW = 206;
      const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, rect.right - menuW));
      setScaleMenuPos({ top: rect.bottom + 6, left });
    }
    setShowScaleMenu(true);
    if (status === 'connected' && isWindowsHost) {
      queryRemoteDisplayScale(displayIdx);
    }
  };

  const toggleAudioMenu = () => {
    if (showAudioMenu) {
      setShowAudioMenu(false);
      return;
    }
    setShowScaleMenu(false);
    const rect = audioBtnRef.current?.getBoundingClientRect();
    if (rect) {
      const menuW = 252;
      const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, rect.right - menuW));
      setAudioMenuPos({ top: rect.bottom + 6, left });
    }
    setShowAudioMenu(true);
  };

  const handleToggleAudioEnabled = () => {
    if (!hostInfo?.audio_available) {
      toggleAudioMenu();
      return;
    }
    const next = !audioEnabled;
    if (next) {
      // Resume AudioContext synchronously inside user click gesture
      void audioPlayerRef.current?.start();
    }
    setAudioEnabled(next);
    refocusDesktop();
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
              title={isHeadlessHost ? '服务器实时系统概览与硬件监控' : '远程桌面'}
              onClick={() => onChangeView('desktop')}
            >
              {isHeadlessHost ? <Activity size={12} /> : <Monitor size={12} />}
              {isHeadlessHost ? '概览' : '桌面'}
            </button>
            {(isUnraidHost || Boolean(embeddedWeb) || tab.activeView === 'web') && (
              <button
                className={`seg-btn ${tab.activeView === 'web' ? 'active' : ''}`}
                title={isUnraidHost ? '直接在软件内打开 UNRAID 管理网页（支持切换对方路由器）' : '内置查看已穿透的内网网页'}
                onClick={() => onChangeView('web')}
              >
                <Globe size={12} />
                网页
              </button>
            )}
            {isHeadlessHost && (
              <button
                className={`seg-btn ${tab.activeView === 'traffic' ? 'active' : ''}`}
                title="VPS 流量分析报表（24 小时 / 30 天 / 账单周期 / 全年 12 个月）"
                onClick={() => onChangeView('traffic')}
              >
                <BarChart3 size={12} />
                流量
              </button>
            )}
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
            <button
              className={`seg-btn ${tab.activeView === 'tunnel' ? 'active' : ''}`}
              title="内网端口穿透（一键打开对方局域网 UNRAID / 爱快路由器 / 光猫后台网页）"
              onClick={() => onChangeView('tunnel')}
            >
              <Network size={12} />
              穿透
            </button>
          </div>

          {transport && (() => {
            const showFpsInPill = !isHeadlessHost && tab.activeView === 'desktop';
            const localMediumLabel =
              localLanInfo?.medium === 'ethernet'
                ? '有线'
                : localLanInfo?.medium === 'wifi'
                ? 'Wi-Fi'
                : '';
            const localPortSuffix =
              localLanInfo?.portName && localLanInfo.portName !== localLanInfo.iface
                ? ` (${localLanInfo.portName} · ${localLanInfo.iface})`
                : localLanInfo?.iface
                ? ` (${localLanInfo.iface})`
                : '';
            const remoteMed = tab.device.telemetry?.net_medium;
            const remoteMbps = tab.device.telemetry?.net_link_mbps || 0;
            const remoteNicText = remoteMed
              ? ` · 远端 ${remoteMed === 'wifi' ? 'Wi-Fi' : '有线'}${
                  remoteMbps >= 1000
                    ? ` ${remoteMbps % 1000 === 0 ? `${remoteMbps / 1000}G` : `${(remoteMbps / 1000).toFixed(1)}G`}`
                    : remoteMbps > 0
                    ? ` ${remoteMbps}M`
                    : ''
                }`
              : '';
            const lanDesc = localMediumLabel
              ? `本机 ${localMediumLabel}${localPortSuffix} 局域网直连${remoteNicText}`
              : `局域网直连${remoteNicText}`;
            const directDesc = tab.device.is_relay_host
              ? `直连本机节点（${tab.device.name}）`
              : tab.directEndpoint
              ? `公网 IPv4 / DDNS 直连 (${tab.directEndpoint})`
              : tab.device.public_ip
              ? `公网 IPv4 直连 (${tab.device.public_ip}:${tab.device.lan_port || 17890})`
              : '公网直连';
            return (
              <button
                type="button"
                className={`badge badge-btn badge-net-pill ${showFpsInPill ? 'with-fps' : 'compact'} ${transport === 'Relay' ? 'badge-blue' : 'badge-green'} ${probingPing ? 'probing' : ''}`}
                disabled={status !== 'connected' || probingPing}
                onClick={() => void handlePingNow()}
                title={`点击立即测速刷新延迟 · ${transport === 'LAN' ? lanDesc : transport === 'Direct' ? directDesc : transport === 'IPv6' ? '公网 IPv6 直连' : transport === 'P2P' ? 'P2P 打洞直连' : activeRelayName ? `中转 VPS (${activeRelayName})` : '海外 VPS 加密中转'}${dualLaneActive ? ' · 双通道独立控流' : ''}${latency !== null ? ` · 平滑延迟 ${latency}ms` : ''}${rawLatency !== null ? `（实时采样 ${rawLatency}ms）` : ''}${showFpsInPill && status === 'connected' ? ` · 实时帧率 ${fpsCount} FPS` : ''}${showFpsInPill && status === 'connected' && abrState && abrState.bitrateKbps < abrState.targetKbps ? ` · 动态码率 ${(abrState.bitrateKbps / 1000).toFixed(1)}/${(abrState.targetKbps / 1000).toFixed(1)} Mbps` : ''}`}
              >
                {probingPing ? (
                  <RefreshCw size={11} className="spin" style={{ flexShrink: 0 }} />
                ) : transport === 'LAN' ? (
                  localLanInfo?.medium === 'ethernet' ? (
                    <EthernetPort size={11} style={{ flexShrink: 0 }} />
                  ) : (
                    <Wifi size={11} style={{ flexShrink: 0 }} />
                  )
                ) : (
                  <Globe size={11} style={{ flexShrink: 0 }} />
                )}
                <span className="net-pill-kind">{transportShort}</span>
                {probingPing ? (
                  <span className="net-pill-probing">测速中...</span>
                ) : (
                  <>
                    <span className="net-pill-rtt">{latency !== null ? `${latency}ms` : '--ms'}</span>
                    {showFpsInPill && (
                      <>
                        <span className="net-pill-sep">·</span>
                        <span className="net-pill-fps">{status === 'connected' ? `${fpsCount}fps` : '--fps'}</span>
                      </>
                    )}
                  </>
                )}
              </button>
            );
          })()}

          {transport === 'Relay' && activeRelayName && (
            <span
              className="badge badge-blue relay-node-badge"
              title={`当前正通过中转 VPS「${activeRelayName}」传输`}
            >
              {activeRelayName}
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
          {!isHeadlessHost && tab.activeView === 'desktop' && (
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
                      屏{d.index + 1} ({d.width}×{d.height}{d.refresh_rate ? ` @ ${d.refresh_rate}Hz` : ''})
                    </option>
                  ))}
                </select>
              )}

              <select
                className="select-sm toolbar-select-quality no-drag"
                value={preset}
                onChange={(e) => {
                  const nextPreset = e.target.value as QualityPreset;
                  userPickedPresetTierRef.current =
                    transport === 'LAN' ? 'lan' : transport === 'Relay' ? 'relay' : 'direct';
                  setPreset(nextPreset);
                  // On a true 4K high-refresh (>65Hz) display, H.264 Level 5.2 caps at 60fps whereas
                  // HEVC (H.265) Level 5.2 natively decodes 4K 120Hz on Apple Silicon VideoToolbox.
                  const curDisp = hostInfo?.displays?.[displayIdx];
                  const canHEVC = Boolean(hostInfo?.hevc_available) && clientHEVCSupported;
                  if (
                    nextPreset === 'gaming-120' &&
                    curDisp &&
                    curDisp.width >= 3000 &&
                    (curDisp.refresh_rate || 0) > 65 &&
                    canHEVC &&
                    videoCodec === 'h264'
                  ) {
                    setVideoCodec('hevc');
                    showTimedDropToast(
                      {
                        kind: 'done',
                        title: `检测到 4K ${curDisp.refresh_rate}Hz 高刷屏，已自动切换 H.265 硬解`,
                        detail: 'H.265 原生支持 4K 120Hz 零拷贝低延迟串流',
                      },
                      3600
                    );
                  } else if (
                    nextPreset === 'gaming-120' &&
                    curDisp &&
                    (curDisp.refresh_rate || 0) > 0 &&
                    (curDisp.refresh_rate || 0) <= 65
                  ) {
                    showTimedDropToast(
                      {
                        kind: 'done',
                        title: `已切至高码率模式（当前屏幕上限 ${curDisp.refresh_rate}Hz）`,
                        detail: `被控端显示器 ${curDisp.width}×${curDisp.height}@${curDisp.refresh_rate}Hz，已自动对齐 ${curDisp.refresh_rate}fps；连接 120Hz+ 高刷屏将自动满帧`,
                      },
                      4200
                    );
                  }
                  e.currentTarget.blur();
                  refocusDesktop();
                }}
                title="画质与帧率策略（60Hz 显示器推荐「原生 4K」，120Hz+ 高刷屏可选「电竞 120Hz」）"
              >
                {Object.entries(PRESETS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v.label}
                  </option>
                ))}
              </select>

              {isWindowsHost && (
                <button
                  ref={scaleBtnRef}
                  type="button"
                  className={`btn btn-sm zoom-trigger-btn ${showScaleMenu ? 'btn-primary' : ''}`}
                  disabled={status !== 'connected' || applyingScale}
                  onClick={toggleScaleMenu}
                  title={`实时调节 Windows 系统显示缩放（与 Windows 设置 → 显示 → 缩放一致，当前 ${winScalePct > 0 ? `${winScalePct}%` : '检测中'}）`}
                >
                  {applyingScale ? <RefreshCw size={12} className="spin" /> : <ZoomIn size={12} />}
                  <span className="zoom-trigger-label">{scaleLabel}</span>
                  <ChevronDown size={11} style={{ opacity: 0.72 }} />
                </button>
              )}

              {hostInfo?.h264_available && WebCodecsH264Decoder.isSupported() && (() => {
                const canHEVC = Boolean(hostInfo.hevc_available) && clientHEVCSupported;
                const activeMode: VideoCodecMode =
                  videoCodec === 'hevc' && !canHEVC ? 'h264' : videoCodec;
                const nextMode: VideoCodecMode =
                  activeMode === 'h264'
                    ? canHEVC
                      ? 'hevc'
                      : 'jpeg'
                    : activeMode === 'hevc'
                    ? 'jpeg'
                    : 'h264';
                const label = activeMode === 'hevc' ? 'H.265' : activeMode === 'h264' ? 'H.264' : '分块';
                const encInfo =
                  activeMode === 'hevc'
                    ? hostInfo.hevc_encoder || 'HEVC'
                    : activeMode === 'h264'
                    ? hostInfo.h264_encoder || 'H.264'
                    : '脏矩形分块';
                const curDisp = hostInfo?.displays?.[displayIdx];
                const dispHzHint = curDisp?.refresh_rate
                  ? ` · 屏 ${curDisp.width}×${curDisp.height}@${curDisp.refresh_rate}Hz`
                  : '';
                const zeroCopyHint =
                  activeMode !== 'jpeg' && hostInfo.zero_copy_capture
                    ? isMacHost
                      ? ' · ScreenCaptureKit 零拷贝'
                      : encInfo === 'libx264'
                      ? ' · X11 共享内存直采'
                      : ' · GPU 零拷贝'
                    : '';
                return (
                  <button
                    className={`btn btn-sm toolbar-btn-codec ${activeMode !== 'jpeg' ? 'btn-primary' : ''}`}
                    title={`当前编码：${label} (${encInfo}${zeroCopyHint}${dispHzHint}) · 点击切换 ${canHEVC ? 'H.264 / H.265 / 分块' : 'H.264 / 分块'}`}
                    onClick={() => {
                      h264DecoderRef.current?.reset();
                      setVideoCodec(nextMode);
                      refocusDesktop();
                    }}
                  >
                    {label}
                  </button>
                );
              })()}

              <div
                ref={audioBtnRef}
                className={`toolbar-audio-group ${effectiveAudioActive ? 'active' : ''}`}
              >
                <button
                  type="button"
                  className="toolbar-audio-main"
                  disabled={status !== 'connected'}
                  onClick={handleToggleAudioEnabled}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    toggleAudioMenu();
                  }}
                  title={
                    !hostInfo?.audio_available
                      ? '远程声音暂不可用（请升级被控端至 v1.4.0+ 或确认远程已连接音频设备）'
                      : effectiveAudioActive
                      ? `远程声音已开启（${
                          activeAudioCodec === AudioCodec.AAC
                            ? 'AAC-LC 128k'
                            : activeAudioCodec === AudioCodec.ADPCM
                            ? 'IMA-ADPCM'
                            : hostInfo.audio_aac && clientAACSupported
                            ? 'AAC-LC 就绪'
                            : '就绪'
                        } · 音量 ${Math.round(audioVolume * 100)}%）· 点击静音`
                      : '远程声音已静音（默认静音 · 零流量）· 点击开启同步声音'
                  }
                >
                  {effectiveAudioActive ? (
                    <Volume2 size={13} style={{ flexShrink: 0 }} />
                  ) : (
                    <VolumeX size={13} style={{ flexShrink: 0 }} />
                  )}
                </button>
                <button
                  type="button"
                  className={`toolbar-audio-caret ${showAudioMenu ? 'open' : ''}`}
                  disabled={status !== 'connected'}
                  onClick={toggleAudioMenu}
                  title="音量与远程扬声器静音设置"
                >
                  <ChevronDown size={11} style={{ flexShrink: 0 }} />
                </button>
              </div>

              <button
                className={`btn btn-sm toolbar-btn-keymap ${
                  isMacHost
                    ? isMac
                      ? keymapMode === 'raw'
                        ? 'btn-primary'
                        : ''
                      : keymapMode === 'cmd-to-ctrl'
                      ? 'btn-primary'
                      : ''
                    : keymapMode === 'cmd-to-ctrl'
                    ? 'btn-primary'
                    : ''
                }`}
                title={
                  isMacHost
                    ? isMac
                      ? '当前目标为 macOS：推荐原样映射 ⌘→⌘（Command 快捷键直通远程 Mac）'
                      : '当前目标为 macOS：切换本机 Ctrl 映射为远程 Command（Ctrl+C/V 当作 ⌘C/V）或原样传递'
                    : '切换 Mac Command 键映射到 Ctrl（复制粘贴更顺手）还是 Win/Super'
                }
                onClick={() => {
                  userToggledKeymapRef.current = true;
                  const next = keymapMode === 'cmd-to-ctrl' ? 'raw' : 'cmd-to-ctrl';
                  setKeymapMode(next);
                  refocusDesktop();
                  const toastTitle = isMacHost
                    ? isMac
                      ? next === 'raw'
                        ? '键位模式：⌘ → ⌘（macOS 原生直通）'
                        : '键位模式：⌘ → Ctrl'
                      : next === 'cmd-to-ctrl'
                      ? '键位模式：Ctrl → ⌘（适配远程 Mac）'
                      : '键位模式：原样键位传递'
                    : next === 'cmd-to-ctrl'
                    ? '键位模式：⌘ → Ctrl'
                    : '键位模式：⌘ → Win（原样映射）';
                  showTimedDropToast({ kind: 'done', title: toastTitle }, 1800);
                }}
              >
                {isMacHost
                  ? isMac
                    ? keymapMode === 'raw'
                      ? '⌘→⌘'
                      : '⌘→Ctrl'
                    : keymapMode === 'cmd-to-ctrl'
                    ? 'Ctrl→⌘'
                    : '原样键位'
                  : keymapMode === 'cmd-to-ctrl'
                  ? '⌘→Ctrl'
                  : '⌘→Win'}
              </button>

              <button
                type="button"
                className={`btn btn-sm toolbar-btn-ime ${imeMode === 'remote' ? 'btn-primary' : ''}`}
                title={
                  imeMode === 'remote'
                    ? '当前：远程输入法直通（按键原样传给远程主机，支持 Windows 原生拼音显示与 Shift 切中/英；点击可切换为 Mac 本地输入法）'
                    : '当前：本机输入法直传（用 Mac 本地输入法拼中文并显示拼音浮条；点击可切换为远程原生输入法）'
                }
                onClick={() => {
                  const next: ImeBridgeMode = imeMode === 'remote' ? 'local' : 'remote';
                  composingRef.current = false;
                  setImePreedit('');
                  if (imeInputRef.current) imeInputRef.current.value = '';
                  setImeMode(next);
                  imeModeRef.current = next;
                  saveImeMode(isWindowsHost, next);
                  refocusDesktop(next);
                  showTimedDropToast(
                    {
                      kind: 'done',
                      title: next === 'remote' ? '输入法：远程原生（支持 Shift 切中/英）' : '输入法：本机直传（带拼音预览）',
                      detail:
                        next === 'remote'
                          ? '按键直通远程系统，直接使用远程主机自带输入法'
                          : '使用本机中文输入法拼字，选词后直传远程主机',
                    },
                    2400
                  );
                }}
              >
                {imeMode === 'remote' ? '远程输入' : '本机输入'}
              </button>

              <span className="toolbar-sep" />

              {!isMacHost && (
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
              )}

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

          {hasKiwiBinding && onOpenVpsPanel && (
            <button
              type="button"
              className="btn btn-sm toolbar-btn-kiwi"
              title="打开搬瓦工 KiwiVM 控制面板（官方流量、电源救援、快照与换机房）"
              onClick={() => onOpenVpsPanel(tab.device)}
            >
              <Cloud size={12} />
              <span>KiwiVM</span>
            </button>
          )}

          <button
            className={`btn btn-sm btn-with-dot toolbar-btn-upgrade ${agentNeedsUpgrade && !upgradingAgent ? 'has-update' : ''}`}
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

          {onDisconnect && (
            <>
              <span className="toolbar-sep" />
              <button
                type="button"
                className={`btn btn-sm toolbar-btn-disconnect ${confirmDisconnect ? 'confirming' : ''}`}
                title={
                  confirmDisconnect
                    ? '3 秒内再次点击即可断开连接并关闭标签页'
                    : '断开当前主机连接并让出控制权（需点击两次确认，防误触）'
                }
                onClick={() => {
                  if (confirmDisconnect) {
                    if (confirmDisconnectTimerRef.current) {
                      window.clearTimeout(confirmDisconnectTimerRef.current);
                      confirmDisconnectTimerRef.current = null;
                    }
                    setConfirmDisconnect(false);
                    onDisconnect();
                    return;
                  }
                  setConfirmDisconnect(true);
                  if (confirmDisconnectTimerRef.current) {
                    window.clearTimeout(confirmDisconnectTimerRef.current);
                  }
                  confirmDisconnectTimerRef.current = window.setTimeout(() => {
                    setConfirmDisconnect(false);
                    confirmDisconnectTimerRef.current = null;
                  }, 3000);
                }}
              >
                <Unplug size={12} />
                <span>{confirmDisconnect ? '确认断开' : '断开'}</span>
              </button>
            </>
          )}
        </div>
      </div>

      {showUpgradeConfirm && (
        <div className="modal-backdrop">
          <div className="modal-card" style={{ width: 440 }}>
            <div className="modal-title" style={{ marginBottom: 12 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                <span className="settings-nav-icon green">
                  <ArrowUpCircle size={14} />
                </span>
                <span>远程升级被控端</span>
              </div>
              <button className="btn btn-icon" onClick={() => setShowUpgradeConfirm(false)} title="关闭" aria-label="关闭">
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
              {agentUpToDate
                ? '当前被控端已是最新版本，如需修复异常仍可点击「强制重装」。'
                : '升级完成后被控端服务将自动重启，并在数秒内无缝重连。'}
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

      {showAudioMenu && audioMenuPos && (
        <div
          ref={audioMenuRef}
          className="zoom-popover audio-popover"
          style={{ top: audioMenuPos.top, left: audioMenuPos.left }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="zoom-popover-header">
            <span>远程系统声音</span>
            <span
              className={`badge ${
                !hostInfo?.audio_available
                  ? 'badge-amber'
                  : effectiveAudioActive
                  ? 'badge-green'
                  : 'badge-muted'
              }`}
              style={{ fontVariantNumeric: 'tabular-nums' }}
            >
              {!hostInfo?.audio_available
                ? '需升级'
                : effectiveAudioActive
                ? activeAudioCodec === AudioCodec.ADPCM
                  ? audioStreamReceiving
                    ? 'ADPCM · 播放中'
                    : 'ADPCM · 待机'
                  : hostInfo.audio_aac && clientAACSupported
                  ? audioStreamReceiving
                    ? 'AAC 128k · 播放中'
                    : 'AAC 128k · 待机'
                  : audioStreamReceiving
                  ? '同步中'
                  : '待机'
                : '已静音'}
            </span>
          </div>

          <div className="zoom-popover-divider" />

          {!hostInfo?.audio_available ? (
            <div className="zoom-popover-empty">
              {hostInfo?.agent_version && isVersionOlder(normalizeVersion(hostInfo.agent_version), '1.4.0')
                ? '请点击工具栏「升级」将远程被控端更新至 v1.4.0+，即可同步远程系统声音（原生 AAC-LC）。'
                : '当前远程主机未检测到可用音频输出设备（或未安装 PulseAudio / PipeWire）。'}
            </div>
          ) : (
            <>
              <div className="audio-popover-row">
                <button
                  type="button"
                  className={`btn btn-sm ${audioEnabled ? 'btn-primary' : ''}`}
                  style={{ width: '100%', justifyContent: 'center' }}
                  onClick={handleToggleAudioEnabled}
                >
                  {audioEnabled ? <Volume2 size={13} /> : <VolumeX size={13} />}
                  {audioEnabled ? '点击静音远程声音' : '开启远程系统声音'}
                </button>
              </div>

              <div className="audio-volume-box">
                <div className="audio-volume-head">
                  <span>播放音量</span>
                  <span className="audio-volume-pct">{Math.round(audioVolume * 100)}%</span>
                </div>
                <input
                  type="range"
                  className="audio-volume-slider"
                  min={0}
                  max={100}
                  step={1}
                  value={Math.round(audioVolume * 100)}
                  onChange={(e) => setAudioVolume(Number(e.target.value) / 100)}
                />
              </div>

              <label
                className={`audio-mute-remote-row ${hostInfo.audio_mute_remote ? '' : 'disabled'}`}
                title={
                  hostInfo.audio_mute_remote
                    ? '开启远程声音时自动将远程主机本地音箱静音，断开或静音时自动恢复原状态'
                    : '当前远程声卡不支持硬件级独立静音（静音本机会同时静音采集流）'
                }
              >
                <div className="audio-mute-remote-text">
                  <span className="audio-mute-remote-title">同步时静音远程音箱</span>
                  <span className="audio-mute-remote-sub">
                    {hostInfo.audio_mute_remote
                      ? '防止远程房间外放，断开自动恢复'
                      : '当前远程声卡不支持独立静音'}
                  </span>
                </div>
                <span
                  className={`sync-switch ${
                    muteRemoteAudio && Boolean(hostInfo.audio_mute_remote) ? 'checked' : ''
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={muteRemoteAudio && Boolean(hostInfo.audio_mute_remote)}
                    disabled={!hostInfo.audio_mute_remote}
                    onChange={(e) => setMuteRemoteAudio(e.target.checked)}
                  />
                  <span className="sync-switch-knob" />
                </span>
              </label>

              <div className="zoom-popover-tip">
                仅当前激活标签页同步声音 · 静音与无声时零流量
              </div>
            </>
          )}
        </div>
      )}

      {showScaleMenu && scaleMenuPos && (
        <div
          ref={scaleMenuRef}
          className="zoom-popover"
          style={{ top: scaleMenuPos.top, left: scaleMenuPos.left }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="zoom-popover-header">
            <span>Windows 显示缩放</span>
            {winRecScalePct > 0 && (
              <span className="zoom-popover-hint">推荐 {winRecScalePct}%</span>
            )}
          </div>

          <div className="zoom-popover-divider" />

          {winAvailScales.length > 0 ? (
            winAvailScales.map((pct) => {
              const active = pct === winScalePct;
              const isRec = pct === winRecScalePct;
              return (
                <button
                  key={pct}
                  type="button"
                  className={`zoom-popover-item ${active ? 'active' : ''}`}
                  disabled={applyingScale}
                  onClick={() => handleSelectDisplayScale(pct)}
                >
                  <span>{pct}%</span>
                  <span className="zoom-popover-right">
                    {isRec && <span className="zoom-popover-hint">推荐</span>}
                    {active && <Check size={12} />}
                  </span>
                </button>
              );
            })
          ) : (
            <div className="zoom-popover-empty">
              请先点击工具栏「升级」将 Windows 被控端更新至最新版，即可实时调节系统缩放。
            </div>
          )}

          <div className="zoom-popover-tip">
            实时调整系统 DPI · 画面完整适配不需拖动
          </div>
        </div>
      )}

      {/* Desktop View (or Live Server Telemetry Dashboard for headless Linux VPS) */}
      <div className="workspace-content">
      {isHeadlessHost ? (
        <>
          <div
            className="srv-monitor-shell"
            style={{ display: tab.activeView === 'desktop' ? 'flex' : 'none' }}
          >
            <ServerMonitor
              visible={visible && tab.activeView === 'desktop'}
              connected={status === 'connected'}
              deviceId={tab.device.id}
              deviceName={tab.device.name}
              agentVersion={currentAgentVer}
              transport={transport}
              activeRelayName={activeRelayName}
              latency={latency}
              latencyHistory={latencyHistory}
              fetchSysStats={fetchSysStats}
              onUpdateTrafficConfig={updateTrafficConfig}
              onOpenTraffic={() => onChangeView('traffic')}
              onOpenTerminal={() => onChangeView('terminal')}
              onRequestUpgrade={() => setShowUpgradeConfirm(true)}
              onOpenVpsPanel={onOpenVpsPanel ? () => onOpenVpsPanel(tab.device) : undefined}
            />
          </div>
          <div
            className="srv-monitor-shell"
            style={{ display: tab.activeView === 'traffic' ? 'flex' : 'none' }}
          >
            <TrafficAnalytics
              visible={visible && tab.activeView === 'traffic'}
              connected={status === 'connected'}
              deviceId={tab.device.id}
              deviceName={tab.device.name}
              agentVersion={currentAgentVer}
              netInterfaces={latestNetInterfaces}
              fetchTrafficReport={fetchTrafficReport}
              onUpdateTrafficConfig={updateTrafficConfig}
              onOpenOverview={() => onChangeView('desktop')}
              onRequestUpgrade={() => setShowUpgradeConfirm(true)}
              onOpenVpsPanel={onOpenVpsPanel ? () => onOpenVpsPanel(tab.device) : undefined}
            />
          </div>
        </>
      ) : (
      <div
        className="desktop-shell"
        style={{ display: tab.activeView === 'desktop' ? 'flex' : 'none' }}
      >
        <div
          ref={viewportRef}
          className={`desktop-viewport ${dragOverDesktop ? 'drag-over-desktop' : ''}`}
          tabIndex={0}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onBlur={() => sessionRef.current?.sendInput({ kind: 'action', action: 'release_all' })}
          onDragEnter={handleDesktopDragEnter}
          onDragOver={handleDesktopDragOver}
          onDragLeave={handleDesktopDragLeave}
          onDrop={(e) => void handleDesktopDrop(e)}
        >
          {/* Mac Local IME bridge (only active in 'local' IME mode): anchored to click point + visible pre-edit pill so pinyin like "zhe'shi" renders right above the native candidate bar! */}
          {imeMode === 'local' && (
            <>
              <input
                ref={imeInputRef}
                type="text"
                aria-label="Remote IME input bridge"
                style={{
                  position: 'absolute',
                  left: `${imeAnchor.x}px`,
                  top: `${imeAnchor.y}px`,
                  width: 2,
                  height: 26,
                  fontSize: 16,
                  lineHeight: '26px',
                  padding: 0,
                  margin: 0,
                  border: 0,
                  outline: 'none',
                  background: 'transparent',
                  color: 'transparent',
                  caretColor: 'transparent',
                  opacity: 0,
                  pointerEvents: 'none',
                  zIndex: 2,
                }}
                onCompositionStart={(e) => {
                  composingRef.current = true;
                  const txt = e.data || e.currentTarget.value || '';
                  if (txt) setImePreedit(txt);
                }}
                onCompositionUpdate={(e) => {
                  composingRef.current = true;
                  setImePreedit(e.data || e.currentTarget.value || '');
                }}
                onCompositionEnd={(e) => {
                  composingRef.current = false;
                  setImePreedit('');
                  const text = e.data || e.currentTarget.value;
                  e.currentTarget.value = '';
                  if (text && status === 'connected' && sessionRef.current) {
                    sessionRef.current.sendInput({ kind: 'text_commit', text });
                  }
                }}
                onChange={(e) => {
                  if (composingRef.current) {
                    setImePreedit(e.currentTarget.value);
                  } else {
                    e.currentTarget.value = '';
                  }
                }}
                onKeyDown={handleKeyDown}
                onKeyUp={handleKeyUp}
                onBlur={() => {
                  composingRef.current = false;
                  setImePreedit('');
                  sessionRef.current?.sendInput({ kind: 'action', action: 'release_all' });
                }}
              />
              {imePreedit && (
                <div
                  className="ime-preedit-pill"
                  style={{ left: `${imeAnchor.x}px`, top: `${imeAnchor.y}px` }}
                >
                  <span className="ime-preedit-text">{imePreedit}</span>
                  <span className="ime-preedit-caret" />
                </div>
              )}
            </>
          )}
          <canvas
            ref={canvasRef}
            className="desktop-canvas"
            onMouseMove={handleMouseMove}
            onMouseDown={handleMouseDown}
            onMouseUp={handleMouseUp}
            onWheel={handleWheel}
            onContextMenu={(e) => e.preventDefault()}
          />
        </div>

        {dragOverDesktop && status === 'connected' && (
          <div className="desktop-drop-banner">
            <Upload size={14} color="#60a5fa" />
            <span>松手即可加密复制文件或文件夹 · 拖进打开的文件夹窗口直传该目录，空白处存桌面</span>
          </div>
        )}
      </div>
      )}

      {/* Admin Terminal View */}
      <RemoteTerminal
        session={sessionRef.current}
        connected={status === 'connected'}
        active={tab.activeView === 'terminal'}
        termId={`term-${tab.tabId}`}
        remoteOS={(hostInfo?.os || tab.device.os || 'windows').toLowerCase()}
        registerListener={registerTermData}
        registerCloseListener={registerTermClose}
      />

      {/* File Manager View */}
      <FileManager
        session={sessionRef.current}
        connected={status === 'connected'}
        active={tab.activeView === 'files'}
        hostLabel={tab.device.name}
        remoteOS={hostInfo?.os || tab.device.os}
        agentVersion={hostInfo?.agent_version}
        registerFileListener={registerFileListener}
        registerFileChunkAck={registerFileChunkAck}
        registerFileDownloadBin={registerFileDownloadBin}
      />

      {/* Embedded Isolated LAN WebUI View (Unraid WebUI / Friend's Router / Docker WebUI) */}
      <EmbeddedWebView
        active={tab.activeView === 'web'}
        connected={status === 'connected'}
        device={tab.device}
        isUnraid={isUnraidHost}
        webSession={embeddedWeb}
        quickTargets={quickWebTargets}
        starting={webStarting}
        error={webError}
        onSelectQuickTarget={(ruleId) => void tunnelPanelRef.current?.openRuleInWeb(ruleId)}
        onRetryStart={() => void tunnelPanelRef.current?.openDefaultWeb()}
        onOpenExternal={() => {
          if (embeddedWeb) {
            void window.wangcontrol?.openLocalUrl?.(embeddedWeb.localUrl);
          }
        }}
        onGoTunnelSettings={() => onChangeView('tunnel')}
      />

      {/* E2EE LAN TCP Port-Forwarding / WebUI Tunnel View */}
      <LanTunnelPanel
        ref={tunnelPanelRef}
        session={sessionRef.current}
        connected={status === 'connected'}
        active={tab.activeView === 'tunnel'}
        device={tab.device}
        registerTunnelReady={registerTunnelReady}
        registerTunnelData={registerTunnelData}
        registerTunnelClose={registerTunnelClose}
        requestLanNetworkInfo={requestLanNetworkInfo}
        onOpenEmbedded={handleOpenEmbeddedWeb}
        onWebStartingChange={handleWebStartingChange}
        onQuickWebTargetsChange={setQuickWebTargets}
        onTunnelStopped={handleTunnelStopped}
      />

      {status !== 'connected' && (() => {
        const isTakenOver = status === 'taken_over';
        const isAuthError =
          status === 'error' && /invalid access secret|认证失败|访问密钥/i.test(statusDetail);
        return (
          <div className="status-overlay">
            <div style={{ fontSize: 16, fontWeight: 600 }}>
              {isTakenOver
                ? '此主机已由另一台控制端接管'
                : isAuthError
                ? '访问密钥验证失败'
                : status === 'error'
                ? '连接失败'
                : status === 'reconnecting'
                ? '正在自动重连'
                : '正在连接远程主机'}
            </div>
            <div style={{ color: 'var(--text-secondary)', maxWidth: 440, lineHeight: 1.55 }}>
              {isTakenOver
                ? '为避免多台设备同时操控鼠标、键盘与剪贴板冲突，本机连接已自动让出且不会自动抢占重连。'
                : isAuthError
                ? `远程主机「${tab.device.name}」拒绝了当前访问密钥，请核对并输入该主机安装时生成的 Access Secret。`
                : statusDetail}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              {isAuthError && onEditSecret && (
                <button className="btn btn-primary" onClick={() => onEditSecret(tab.device)}>
                  <KeyRound size={13} />
                  修改此设备密钥
                </button>
              )}
              {hasKiwiBinding && onOpenVpsPanel && !isTakenOver && (
                <button className="btn" onClick={() => onOpenVpsPanel(tab.device)}>
                  <Cloud size={13} color="#38bdf8" />
                  搬瓦工带外救援
                </button>
              )}
              <button
                className={isAuthError ? 'btn' : 'btn btn-primary'}
                onClick={() => sessionRef.current?.reconnectNow()}
              >
                <RefreshCw size={13} />
                {isTakenOver ? '重新接管此主机' : '立即重试'}
              </button>
              {isTakenOver && onDisconnect && (
                <button className="btn" onClick={onDisconnect}>
                  <X size={13} />
                  关闭标签页
                </button>
              )}
            </div>
          </div>
        );
      })()}
      </div>

      {dropToast && (
        dropToast.isTransfer ? (
          <div className={`transfer-card ${dropToast.kind}`}>
            <div className="transfer-card-top">
              <div className={`transfer-icon-box ${dropToast.kind}`}>
                {dropToast.kind === 'uploading' ? (
                  <Upload size={16} />
                ) : dropToast.kind === 'downloading' ? (
                  <Download size={16} />
                ) : dropToast.kind === 'done' ? (
                  <CheckCircle2 size={17} />
                ) : (
                  <ShieldAlert size={17} />
                )}
              </div>

              <div className="transfer-card-info">
                <div className="transfer-card-title" title={dropToast.title}>{dropToast.title}</div>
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
                {(dropToast.kind === 'uploading' || dropToast.kind === 'downloading') && (
                  <button
                    type="button"
                    className="transfer-cancel-btn"
                    title="取消本次传输"
                    onClick={() => {
                      dropAbortRef.current = true;
                    }}
                  >
                    <X size={13} />
                  </button>
                )}
                {dropToast.kind === 'done' && dropToast.revealPath && (
                  <button
                    type="button"
                    className="transfer-cancel-btn"
                    title="在本地打开所在位置"
                    onClick={() => void window.wangcontrol?.dlReveal?.(dropToast.revealPath!)}
                  >
                    <FolderOpen size={13} />
                  </button>
                )}
              </div>
            </div>

            {typeof dropToast.pct === 'number' && dropToast.kind !== 'error' && (
              <div className="transfer-progress-track">
                <div
                  className={`transfer-progress-fill ${dropToast.kind === 'downloading' ? 'uploading' : dropToast.kind}`}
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
              {dropToast.kind === 'uploading' || dropToast.kind === 'downloading' ? (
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

      {!dropToast && remoteClipCard && (
        <div className={`clip-file-card ${remoteClipCard.mode}`}>
          <div className="transfer-card-top">
            <div className={`transfer-icon-box ${remoteClipCard.mode === 'ready' ? 'done' : 'downloading'}`}>
              {remoteClipCard.mode === 'ready' ? <CheckCircle2 size={17} /> : <FileDown size={16} />}
            </div>
            <div className="transfer-card-info">
              <div
                className="transfer-card-title"
                title={
                  remoteClipCard.files.length === 1
                    ? remoteClipCard.files[0].name
                    : remoteClipCard.files.map((f) => f.name).join('、')
                }
              >
                {remoteClipCard.mode === 'ready'
                  ? '已复制到本机剪贴板'
                  : remoteClipCard.files.length === 1
                  ? `远程已复制「${remoteClipCard.files[0].name}」`
                  : `远程已复制 ${remoteClipCard.files.length} 个项目`}
              </div>
              <div className="transfer-card-sub">
                <span className="transfer-filename">
                  {remoteClipCard.mode === 'ready'
                    ? `${
                        remoteClipCard.files.length === 1
                          ? remoteClipCard.files[0].name
                          : `${remoteClipCard.files.length} 项`
                      } · 切回本机按 ${isMac ? '⌘V' : 'Ctrl+V'} 即可粘贴`
                    : `${remoteClipCard.truncated ? '≥ ' : ''}${formatBytes(remoteClipCard.totalBytes)} · 共 ${
                        remoteClipCard.truncated ? `${remoteClipCard.totalFiles}+` : remoteClipCard.totalFiles
                      } 个文件`}
                </span>
              </div>
            </div>
            <button
              type="button"
              className="transfer-cancel-btn"
              title="关闭提示"
              onClick={() => {
                if (remoteClipCardTimerRef.current) {
                  clearTimeout(remoteClipCardTimerRef.current);
                  remoteClipCardTimerRef.current = null;
                }
                setRemoteClipCard(null);
              }}
            >
              <X size={13} />
            </button>
          </div>
          <div className="clip-file-card-actions">
            {remoteClipCard.mode === 'offer' ? (
              <>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => void pullRemoteClipFiles(remoteClipCard.files, 'clipboard')}
                >
                  <ClipboardCopy size={12} />
                  复制到本机剪贴板
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void pullRemoteClipFiles(remoteClipCard.files, 'folder')}
                >
                  <FolderOpen size={12} />
                  直接保存到文件夹
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void pullRemoteClipFiles(remoteClipCard.files, 'folder')}
              >
                <FolderOpen size={12} />
                另存到文件夹...
              </button>
            )}
          </div>
        </div>
      )}
      <FileConflictModal prompt={dropConflict} onResolve={resolveDropConflict} />
    </div>
  );
};
