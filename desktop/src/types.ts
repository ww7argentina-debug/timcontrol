import { DeviceInfo } from './lib/protocol';
import { MacKeymapMode } from './lib/keymap';

export interface RelayEntry {
  id: string;
  name: string;
  url: string;
  secret: string;
  enabled: boolean;
  /** 'all' (default) mounts on every host; 'selected' mounts ONLY on allowedDeviceIds. */
  scopeMode?: 'all' | 'selected';
  /** Explicit host device IDs permitted to mount this relay when scopeMode === 'selected'. */
  allowedDeviceIds?: string[];
  /** Optional remembered device ID of the colocated relay VPS so self-matching survives unregistering from itself. */
  hostDeviceId?: string;
}

export interface AppSettings {
  relayUrl: string;
  relaySecret: string;
  relays?: RelayEntry[];
  defaultAccessSecret: string;
  macKeymapMode: MacKeymapMode;
  defaultQuality: number;
  defaultMaxFps: number;
  defaultScale: number;
  preferLan: boolean;
  githubRepo: string;
  githubToken: string;
}

export interface UpdateCheckResult {
  hasUpdate: boolean;
  currentVersion: string;
  latestVersion: string;
  releaseUrl: string;
  assetName: string;
  assetUrl: string;
  browserUrl: string;
}

export interface ManualDevice {
  id: string;
  name: string;
  group: string;
  host: string;
  port: number;
  os: string;
  accessSecret?: string;
}

export type RouteMode = 'auto' | 'lan' | 'p2p' | 'relay';

export type TabViewKind = 'desktop' | 'web' | 'traffic' | 'terminal' | 'files' | 'tunnel';

export interface OpenTab {
  tabId: string;
  device: DeviceInfo;
  accessSecret: string;
  routeMode: RouteMode;
  preferredRelayUrl?: string;
  preferredRelayName?: string;
  directEndpoint?: string;
  activeView: TabViewKind;
}

export type NetMedium = 'wifi' | 'ethernet' | 'unknown';

export interface LocalLanMediumInfo {
  medium: NetMedium;
  iface: string;
  portName: string;
}

export interface LanHostProbeResult {
  reachable: boolean;
  rttMs: number | null;
  exactMs: number | null;
  localMedium: NetMedium;
  localIface: string;
  localPortName: string;
  telemetry?: DeviceInfo['telemetry'];
}

export interface LanProbeStatus {
  reachable: boolean;
  rttMs: number | null;
  exactMs: number | null;
  history: number[]; // up to 20 samples; -1 = timeout/unreachable
  localMedium: NetMedium;
  localIface?: string;
  localPortName?: string;
  updatedAt: number;
}

export interface MainWSEvent {
  id: number;
  type: 'text' | 'binary' | 'close';
  text?: string;
  binary?: Uint8Array;
  reason?: string;
}

export interface MainTunnelEvent {
  type: 'open' | 'data' | 'close';
  ruleId: string;
  streamId: number;
  target?: string;
  binary?: Uint8Array;
}

declare global {
  interface Window {
    wangcontrol?: {
      platform: string;
      getVersion: () => Promise<string>;
      discoverLAN: (
        knownTargets?: Array<{ ip: string; port?: number }>
      ) => Promise<{ devices: DeviceInfo[]; subnets: string[] } | DeviceInfo[]>;
      probeLanHost?: (ip: string, port?: number, timeoutMs?: number) => Promise<LanHostProbeResult>;
      getLanMedium?: (targetIp?: string) => Promise<LocalLanMediumInfo>;
      openRDP: (host: string) => Promise<{ ok: boolean; error?: string }>;
      readClipboard: () => Promise<string>;
      writeClipboard: (text: string) => Promise<void>;
      readClipboardPayload?: () => Promise<{ text?: string; image_base64?: string; image_mime?: string }>;
      writeClipboardPayload?: (payload: { text?: string; image_base64?: string; image_mime?: string }) => Promise<void>;
      readClipboardFiles?: () => Promise<string[]>;
      writeClipboardFiles?: (paths: string[]) => Promise<{ ok: boolean; error?: string }>;
      clipCacheBegin?: () => Promise<{ ok: boolean; dirPath?: string; error?: string }>;
      dlPickDir?: (title?: string) => Promise<{ ok: boolean; canceled?: boolean; dirPath?: string }>;
      dlPickSave?: (defaultName: string) => Promise<{ ok: boolean; canceled?: boolean; filePath?: string }>;
      dlCheckConflicts?: (
        baseDir: string,
        relPaths: string[]
      ) => Promise<Array<{ relPath: string; existingPath: string; isDir: boolean; size: number; modTime: number }>>;
      dlMkdir?: (dirPath: string) => Promise<{ ok: boolean; error?: string }>;
      dlOpen?: (filePath: string) => Promise<{ ok: boolean; id?: number; path?: string; error?: string }>;
      dlWrite?: (id: number, chunk: Uint8Array) => Promise<{ ok: boolean; error?: string }>;
      dlClose?: (id: number, abort?: boolean) => Promise<{ ok: boolean }>;
      dlReveal?: (targetPath: string) => Promise<void>;
      localExpandPaths?: (paths: string[]) => Promise<{
        files: Array<{
          localPath: string;
          name: string;
          size: number;
          lastModified: number;
          relativeParts: string[];
          displayPath: string;
        }>;
        mkdirDirs: string[][];
        topLevelFolders: string[];
        topLevelFiles: string[];
        skippedUnreadable: number;
        totalBytes: number;
      }>;
      localReadChunk?: (filePath: string, offset: number, length: number) => Promise<Uint8Array>;
      checkUpdate: (opts: { repo?: string; token?: string }) => Promise<UpdateCheckResult>;
      installUpdate: (opts: {
        assetUrl: string;
        browserUrl: string;
        assetName: string;
        token?: string;
      }) => Promise<{ ok: boolean; message: string }>;
      wsOpen?: (url: string, timeoutMs?: number) => Promise<{ id: number }>;
      wsSendText?: (id: number, text: string) => void;
      wsSendBinary?: (id: number, data: Uint8Array) => void;
      wsClose?: (id: number) => void;
      onWSEvent?: (listener: (ev: MainWSEvent) => void) => () => void;
      toggleFullscreen?: () => Promise<boolean>;
      isFullscreen?: () => Promise<boolean>;
      onFullscreenChanged?: (listener: (isFs: boolean) => void) => () => void;
      onNetworkChanged?: (listener: () => void) => () => void;
      tunnelListen?: (opts: {
        ruleId: string;
        target: string;
        preferredLocalPort?: number;
      }) => Promise<{ ok: boolean; localPort?: number; error?: string }>;
      tunnelReady?: (streamId: number, ok: boolean) => void;
      tunnelWrite?: (streamId: number, data: Uint8Array) => void;
      tunnelCloseStream?: (streamId: number) => void;
      tunnelStop?: (ruleId: string) => Promise<{ ok: boolean }>;
      onTunnelEvent?: (listener: (ev: MainTunnelEvent) => void) => () => void;
      openLocalUrl?: (url: string) => Promise<{ ok: boolean; error?: string }>;
      openExternalUrl?: (url: string) => Promise<{ ok: boolean; error?: string }>;
      getHostname?: () => Promise<string>;
      vaultSecretSet?: (
        key: string,
        value: string
      ) => Promise<{ ok: boolean; encrypted?: boolean; error?: string }>;
      vaultSecretGet?: (key: string) => Promise<string>;
      vaultSecretDel?: (key: string) => Promise<{ ok: boolean; error?: string }>;
      vaultExportFile?: (
        defaultName: string,
        content: string
      ) => Promise<{ ok: boolean; canceled?: boolean; filePath?: string; error?: string }>;
      vaultImportFile?: () => Promise<{
        ok: boolean;
        canceled?: boolean;
        filePath?: string;
        content?: string;
        error?: string;
      }>;
      vaultPickMirrorDir?: () => Promise<{ ok: boolean; canceled?: boolean; dirPath?: string }>;
      vaultWriteMirror?: (
        dirPath: string,
        content: string
      ) => Promise<{ ok: boolean; filePath?: string; error?: string }>;
      vaultReadMirror?: (
        dirPath: string
      ) => Promise<{ ok: boolean; exists?: boolean; filePath?: string; content?: string; error?: string }>;
      gdriveStatus?: () => Promise<{ connected: boolean; email?: string; clientId?: string }>;
      gdriveDisconnect?: () => Promise<{ ok: boolean }>;
      gdriveAuth?: (opts: {
        clientId: string;
        clientSecret?: string;
      }) => Promise<{ ok: boolean; email?: string; error?: string }>;
      gdriveUploadVault?: (
        content: string
      ) => Promise<{ ok: boolean; fileId?: string; modifiedTime?: string; error?: string }>;
      gdriveDownloadVault?: () => Promise<{
        ok: boolean;
        exists?: boolean;
        content?: string;
        modifiedTime?: string;
        error?: string;
      }>;
      kiwivmCall?: (opts: {
        veid: string;
        apiKey: string;
        endpoint: string;
        params?: Record<string, string>;
      }) => Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }>;
    };
  }
}

export interface ElectronWebviewElement extends HTMLElement {
  src: string;
  partition: string;
  goBack: () => void;
  goForward: () => void;
  reload: () => void;
  canGoBack: () => boolean;
  canGoForward: () => boolean;
  getURL: () => string;
}
