import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('wangcontrol', {
  platform: process.platform,
  getVersion: (): Promise<string> => ipcRenderer.invoke('wangcontrol:version'),
  discoverLAN: (knownTargets?: Array<{ ip: string; port?: number }>): Promise<unknown> =>
    ipcRenderer.invoke('wangcontrol:discover-lan', knownTargets),
  probeLanHost: (ip: string, port = 17890, timeoutMs = 1800): Promise<unknown> =>
    ipcRenderer.invoke('wangcontrol:probe-lan-host', ip, port, timeoutMs),
  getLanMedium: (targetIp?: string): Promise<unknown> =>
    ipcRenderer.invoke('wangcontrol:get-lan-medium', targetIp),
  openRDP: (host: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('wangcontrol:open-rdp', host),
  readClipboard: (): Promise<string> => ipcRenderer.invoke('wangcontrol:clipboard-read'),
  writeClipboard: (text: string): Promise<void> => ipcRenderer.invoke('wangcontrol:clipboard-write', text),
  readClipboardPayload: (): Promise<{ text?: string; image_base64?: string; image_mime?: string }> =>
    ipcRenderer.invoke('wangcontrol:clipboard-read-payload'),
  writeClipboardPayload: (payload: { text?: string; image_base64?: string; image_mime?: string }): Promise<void> =>
    ipcRenderer.invoke('wangcontrol:clipboard-write-payload', payload),
  checkUpdate: (opts: { repo?: string; token?: string }) => ipcRenderer.invoke('wangcontrol:check-update', opts),
  installUpdate: (opts: { assetUrl: string; browserUrl: string; assetName: string; token?: string }) =>
    ipcRenderer.invoke('wangcontrol:install-update', opts),
  wsOpen: (url: string, timeoutMs = 4000): Promise<{ id: number }> =>
    ipcRenderer.invoke('wangcontrol:ws-open', url, timeoutMs),
  wsSendText: (id: number, text: string): void => {
    ipcRenderer.send('wangcontrol:ws-send-text', id, text);
  },
  wsSendBinary: (id: number, data: Uint8Array): void => {
    ipcRenderer.send('wangcontrol:ws-send-bin', id, data);
  },
  wsClose: (id: number): void => {
    ipcRenderer.send('wangcontrol:ws-close', id);
  },
  onWSEvent: (listener: (ev: unknown) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => listener(payload);
    ipcRenderer.on('wangcontrol:ws-event', handler);
    return () => {
      ipcRenderer.removeListener('wangcontrol:ws-event', handler);
    };
  },
  toggleFullscreen: (): Promise<boolean> => ipcRenderer.invoke('wangcontrol:toggle-fullscreen'),
  isFullscreen: (): Promise<boolean> => ipcRenderer.invoke('wangcontrol:is-fullscreen'),
  onFullscreenChanged: (listener: (isFs: boolean) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, isFs: boolean) => listener(Boolean(isFs));
    ipcRenderer.on('wangcontrol:fullscreen-changed', handler);
    return () => {
      ipcRenderer.removeListener('wangcontrol:fullscreen-changed', handler);
    };
  },
  onNetworkChanged: (listener: () => void): (() => void) => {
    const handler = () => listener();
    ipcRenderer.on('wangcontrol:network-changed', handler);
    return () => {
      ipcRenderer.removeListener('wangcontrol:network-changed', handler);
    };
  },
  tunnelListen: (opts: {
    ruleId: string;
    target: string;
    preferredLocalPort?: number;
  }): Promise<{ ok: boolean; localPort?: number; error?: string }> =>
    ipcRenderer.invoke('wangcontrol:tunnel-listen', opts),
  tunnelReady: (streamId: number, ok: boolean): void => {
    ipcRenderer.send('wangcontrol:tunnel-ready', streamId, ok);
  },
  tunnelWrite: (streamId: number, data: Uint8Array): void => {
    ipcRenderer.send('wangcontrol:tunnel-write', streamId, data);
  },
  tunnelCloseStream: (streamId: number): void => {
    ipcRenderer.send('wangcontrol:tunnel-close-stream', streamId);
  },
  tunnelStop: (ruleId: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('wangcontrol:tunnel-stop', ruleId),
  onTunnelEvent: (listener: (ev: unknown) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => listener(payload);
    ipcRenderer.on('wangcontrol:tunnel-event', handler);
    return () => {
      ipcRenderer.removeListener('wangcontrol:tunnel-event', handler);
    };
  },
  openLocalUrl: (url: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('wangcontrol:open-local-url', url),
});
