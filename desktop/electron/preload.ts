import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('timcontrol', {
  platform: process.platform,
  getVersion: (): Promise<string> => ipcRenderer.invoke('timcontrol:version'),
  discoverLAN: (): Promise<unknown> => ipcRenderer.invoke('timcontrol:discover-lan'),
  openRDP: (host: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke('timcontrol:open-rdp', host),
  readClipboard: (): Promise<string> => ipcRenderer.invoke('timcontrol:clipboard-read'),
  writeClipboard: (text: string): Promise<void> => ipcRenderer.invoke('timcontrol:clipboard-write', text),
  checkUpdate: (opts: { repo?: string; token?: string }) => ipcRenderer.invoke('timcontrol:check-update', opts),
  installUpdate: (opts: { assetUrl: string; browserUrl: string; assetName: string; token?: string }) =>
    ipcRenderer.invoke('timcontrol:install-update', opts),
});
