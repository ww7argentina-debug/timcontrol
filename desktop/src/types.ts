import { DeviceInfo } from './lib/protocol';
import { MacKeymapMode } from './lib/keymap';

export interface RelayEntry {
  id: string;
  name: string;
  url: string;
  secret: string;
  enabled: boolean;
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

export interface OpenTab {
  tabId: string;
  device: DeviceInfo;
  accessSecret: string;
  routeMode: RouteMode;
  preferredRelayUrl?: string;
  preferredRelayName?: string;
  activeView: 'desktop' | 'traffic' | 'terminal' | 'files';
}

export interface MainWSEvent {
  id: number;
  type: 'text' | 'binary' | 'close';
  text?: string;
  binary?: Uint8Array;
  reason?: string;
}

declare global {
  interface Window {
    wangcontrol?: {
      platform: string;
      getVersion: () => Promise<string>;
      discoverLAN: (
        knownTargets?: Array<{ ip: string; port?: number }>
      ) => Promise<{ devices: DeviceInfo[]; subnets: string[] } | DeviceInfo[]>;
      openRDP: (host: string) => Promise<{ ok: boolean; error?: string }>;
      readClipboard: () => Promise<string>;
      writeClipboard: (text: string) => Promise<void>;
      readClipboardPayload?: () => Promise<{ text?: string; image_base64?: string; image_mime?: string }>;
      writeClipboardPayload?: (payload: { text?: string; image_base64?: string; image_mime?: string }) => Promise<void>;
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
    };
  }
}
