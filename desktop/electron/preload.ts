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
  readClipboardFiles: (): Promise<string[]> => ipcRenderer.invoke('wangcontrol:clipboard-read-files'),
  writeClipboardFiles: (paths: string[]): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('wangcontrol:clipboard-write-files', paths),
  clipCacheBegin: (): Promise<{ ok: boolean; dirPath?: string; error?: string }> =>
    ipcRenderer.invoke('wangcontrol:clip-cache-begin'),
  dlPickDir: (title?: string): Promise<{ ok: boolean; canceled?: boolean; dirPath?: string }> =>
    ipcRenderer.invoke('wangcontrol:dl-pick-dir', title),
  dlPickSave: (defaultName: string): Promise<{ ok: boolean; canceled?: boolean; filePath?: string }> =>
    ipcRenderer.invoke('wangcontrol:dl-pick-save', defaultName),
  dlCheckConflicts: (
    baseDir: string,
    relPaths: string[]
  ): Promise<Array<{ relPath: string; existingPath: string; isDir: boolean; size: number; modTime: number }>> =>
    ipcRenderer.invoke('wangcontrol:dl-check-conflicts', baseDir, relPaths),
  dlMkdir: (dirPath: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('wangcontrol:dl-mkdir', dirPath),
  dlOpen: (filePath: string): Promise<{ ok: boolean; id?: number; path?: string; error?: string }> =>
    ipcRenderer.invoke('wangcontrol:dl-open', filePath),
  dlWrite: (id: number, chunk: Uint8Array): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('wangcontrol:dl-write', id, chunk),
  dlClose: (id: number, abort?: boolean): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke('wangcontrol:dl-close', id, abort),
  dlReveal: (targetPath: string): Promise<void> => ipcRenderer.invoke('wangcontrol:dl-reveal', targetPath),
  localExpandPaths: (paths: string[]): Promise<{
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
  }> => ipcRenderer.invoke('wangcontrol:local-expand-paths', paths),
  localReadChunk: (filePath: string, offset: number, length: number): Promise<Uint8Array> =>
    ipcRenderer.invoke('wangcontrol:local-read-chunk', filePath, offset, length),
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
  openExternalUrl: (url: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('wangcontrol:open-external-url', url),
  getHostname: (): Promise<string> => ipcRenderer.invoke('wangcontrol:get-hostname'),
  vaultSecretSet: (key: string, value: string): Promise<{ ok: boolean; encrypted?: boolean; error?: string }> =>
    ipcRenderer.invoke('wangcontrol:vault-secret-set', key, value),
  vaultSecretGet: (key: string): Promise<string> => ipcRenderer.invoke('wangcontrol:vault-secret-get', key),
  vaultSecretDel: (key: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('wangcontrol:vault-secret-del', key),
  vaultExportFile: (
    defaultName: string,
    content: string
  ): Promise<{ ok: boolean; canceled?: boolean; filePath?: string; error?: string }> =>
    ipcRenderer.invoke('wangcontrol:vault-export-file', defaultName, content),
  vaultImportFile: (): Promise<{ ok: boolean; canceled?: boolean; filePath?: string; content?: string; error?: string }> =>
    ipcRenderer.invoke('wangcontrol:vault-import-file'),
  vaultPickMirrorDir: (): Promise<{ ok: boolean; canceled?: boolean; dirPath?: string }> =>
    ipcRenderer.invoke('wangcontrol:vault-pick-mirror-dir'),
  vaultWriteMirror: (
    dirPath: string,
    content: string
  ): Promise<{ ok: boolean; filePath?: string; error?: string }> =>
    ipcRenderer.invoke('wangcontrol:vault-write-mirror', dirPath, content),
  vaultReadMirror: (
    dirPath: string
  ): Promise<{ ok: boolean; exists?: boolean; filePath?: string; content?: string; error?: string }> =>
    ipcRenderer.invoke('wangcontrol:vault-read-mirror', dirPath),
  gdriveStatus: (): Promise<{ connected: boolean; email?: string; clientId?: string }> =>
    ipcRenderer.invoke('wangcontrol:gdrive-status'),
  gdriveDisconnect: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('wangcontrol:gdrive-disconnect'),
  gdriveAuth: (opts: {
    clientId: string;
    clientSecret?: string;
  }): Promise<{ ok: boolean; email?: string; error?: string }> =>
    ipcRenderer.invoke('wangcontrol:gdrive-auth', opts),
  gdriveUploadVault: (
    content: string
  ): Promise<{ ok: boolean; fileId?: string; modifiedTime?: string; error?: string }> =>
    ipcRenderer.invoke('wangcontrol:gdrive-upload-vault', content),
  gdriveDownloadVault: (): Promise<{
    ok: boolean;
    exists?: boolean;
    content?: string;
    modifiedTime?: string;
    error?: string;
  }> => ipcRenderer.invoke('wangcontrol:gdrive-download-vault'),
  kiwivmCall: (opts: {
    veid: string;
    apiKey: string;
    endpoint: string;
    params?: Record<string, string>;
  }): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> =>
    ipcRenderer.invoke('wangcontrol:kiwivm-call', opts),
});
