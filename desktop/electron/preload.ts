import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('timcontrol', {
  platform: process.platform,
  getVersion: (): Promise<string> => ipcRenderer.invoke('timcontrol:version'),
  discoverLAN: (knownTargets?: Array<{ ip: string; port?: number }>): Promise<unknown> =>
    ipcRenderer.invoke('timcontrol:discover-lan', knownTargets),
  openRDP: (host: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('timcontrol:open-rdp', host),
  readClipboard: (): Promise<string> => ipcRenderer.invoke('timcontrol:clipboard-read'),
  writeClipboard: (text: string): Promise<void> => ipcRenderer.invoke('timcontrol:clipboard-write', text),
  readClipboardPayload: (): Promise<{ text?: string; image_base64?: string; image_mime?: string }> =>
    ipcRenderer.invoke('timcontrol:clipboard-read-payload'),
  writeClipboardPayload: (payload: { text?: string; image_base64?: string; image_mime?: string }): Promise<void> =>
    ipcRenderer.invoke('timcontrol:clipboard-write-payload', payload),
  checkUpdate: (opts: { repo?: string; token?: string }) => ipcRenderer.invoke('timcontrol:check-update', opts),
  installUpdate: (opts: { assetUrl: string; browserUrl: string; assetName: string; token?: string }) =>
    ipcRenderer.invoke('timcontrol:install-update', opts),
  wsOpen: (url: string, timeoutMs = 4000): Promise<{ id: number }> =>
    ipcRenderer.invoke('timcontrol:ws-open', url, timeoutMs),
  wsSendText: (id: number, text: string): void => {
    ipcRenderer.send('timcontrol:ws-send-text', id, text);
  },
  wsSendBinary: (id: number, data: Uint8Array): void => {
    ipcRenderer.send('timcontrol:ws-send-bin', id, data);
  },
  wsClose: (id: number): void => {
    ipcRenderer.send('timcontrol:ws-close', id);
  },
  onWSEvent: (listener: (ev: unknown) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: unknown) => listener(payload);
    ipcRenderer.on('timcontrol:ws-event', handler);
    return () => {
      ipcRenderer.removeListener('timcontrol:ws-event', handler);
    };
  },
  toggleFullscreen: (): Promise<boolean> => ipcRenderer.invoke('timcontrol:toggle-fullscreen'),
  isFullscreen: (): Promise<boolean> => ipcRenderer.invoke('timcontrol:is-fullscreen'),
  onFullscreenChanged: (listener: (isFs: boolean) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, isFs: boolean) => listener(Boolean(isFs));
    ipcRenderer.on('timcontrol:fullscreen-changed', handler);
    return () => {
      ipcRenderer.removeListener('timcontrol:fullscreen-changed', handler);
    };
  },
});
