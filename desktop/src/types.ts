import { DeviceInfo } from './lib/protocol';
import { MacKeymapMode } from './lib/keymap';

export interface AppSettings {
  relayUrl: string;
  relaySecret: string;
  defaultAccessSecret: string;
  macKeymapMode: MacKeymapMode;
  defaultQuality: number;
  defaultMaxFps: number;
  defaultScale: number;
  preferLan: boolean;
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

export type RouteMode = 'auto' | 'lan' | 'relay';

export interface OpenTab {
  tabId: string;
  device: DeviceInfo;
  accessSecret: string;
  routeMode: RouteMode;
  activeView: 'desktop' | 'terminal' | 'files';
}

declare global {
  interface Window {
    timcontrol?: {
      platform: string;
      discoverLAN: () => Promise<DeviceInfo[]>;
      readClipboard: () => Promise<string>;
      writeClipboard: (text: string) => Promise<void>;
    };
  }
}
