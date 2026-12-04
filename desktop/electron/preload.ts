import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('timcontrol', {
  platform: process.platform,
  discoverLAN: (): Promise<unknown[]> => ipcRenderer.invoke('timcontrol:discover-lan'),
  readClipboard: (): Promise<string> => ipcRenderer.invoke('timcontrol:clipboard-read'),
  writeClipboard: (text: string): Promise<void> => ipcRenderer.invoke('timcontrol:clipboard-write', text),
});
