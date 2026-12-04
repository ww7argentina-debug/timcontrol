import { app, BrowserWindow, clipboard, ipcMain, Menu, shell } from 'electron';
import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const DEFAULT_GITHUB_REPO = 'ww7argentina-debug/timcontrol';

let mainWindow: BrowserWindow | null = null;

function createWindow() {
  const isMac = process.platform === 'darwin';
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: '#0b0f17',
    title: 'TimControl',
    icon: path.join(__dirname, '../dist/icon.png'),
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    trafficLightPosition: isMac ? { x: 16, y: 15 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  const devURL = process.env.VITE_DEV_SERVER_URL;
  if (devURL) {
    mainWindow.loadURL(devURL);
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function getBroadcastAddresses(): string[] {
  const addrs = new Set<string>(['255.255.255.255', '127.0.0.1']);
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && info.address && info.netmask) {
        const ip = info.address.split('.').map(Number);
        const mask = info.netmask.split('.').map(Number);
        if (ip.length === 4 && mask.length === 4) {
          const bcast = ip.map((v, i) => (v | (~mask[i] & 255))).join('.');
          addrs.add(bcast);
        }
      }
    }
  }
  return Array.from(addrs);
}

function discoverLANDevices(timeoutMs = 1200): Promise<unknown[]> {
  return new Promise((resolve) => {
    const found = new Map<string, unknown>();
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    const finish = () => {
      try {
        sock.close();
      } catch {
        // ignore
      }
      resolve(Array.from(found.values()));
    };

    const timer = setTimeout(finish, timeoutMs);

    sock.on('error', () => {
      clearTimeout(timer);
      finish();
    });

    sock.on('message', (msg, rinfo) => {
      try {
        const dev = JSON.parse(msg.toString('utf8'));
        if (dev && typeof dev.id === 'string') {
          if (!Array.isArray(dev.lan_ips) || dev.lan_ips.length === 0) {
            dev.lan_ips = [rinfo.address];
          } else if (!dev.lan_ips.includes(rinfo.address)) {
            dev.lan_ips.unshift(rinfo.address);
          }
          dev.online = true;
          found.set(dev.id, dev);
        }
      } catch {
        // ignore malformed packets
      }
    });

    sock.bind(0, () => {
      try {
        sock.setBroadcast(true);
      } catch {
        // ignore
      }
      const payload = Buffer.from('TIMCONTROL_DISCOVER');
      for (const target of getBroadcastAddresses()) {
        sock.send(payload, 0, payload.length, 17891, target);
      }
    });
  });
}

app.whenReady().then(() => {
  if (process.platform === 'darwin') {
    const template: Electron.MenuItemConstructorOptions[] = [
      {
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
        ],
      },
      {
        label: 'View',
        submenu: [
          { role: 'reload' },
          { role: 'toggleDevTools' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
      {
        label: 'Window',
        submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'close' }],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  ipcMain.handle('timcontrol:discover-lan', async () => discoverLANDevices(1200));
  ipcMain.handle('timcontrol:clipboard-read', () => clipboard.readText());
  ipcMain.handle('timcontrol:clipboard-write', (_ev, text: string) => {
    clipboard.writeText(text || '');
  });
  ipcMain.handle('timcontrol:platform', () => process.platform);
  ipcMain.handle('timcontrol:version', () => app.getVersion());

  ipcMain.handle('timcontrol:check-update', async (_ev, opts: { repo?: string; token?: string }) => {
    const repo = (opts?.repo || DEFAULT_GITHUB_REPO).trim();
    const token = (opts?.token || '').trim();
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': `TimControl/${app.getVersion()}`,
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    const resp = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers });
    if (!resp.ok) {
      if (resp.status === 404) {
        throw new Error('未找到 Release（私有仓库请在「设置」中填入 GitHub Token）');
      }
      throw new Error(`检查更新失败 (HTTP ${resp.status})`);
    }
    const rel = (await resp.json()) as {
      tag_name: string;
      html_url: string;
      assets: Array<{ name: string; url: string; browser_download_url: string }>;
    };
    const currentVersion = app.getVersion().replace(/^v/, '');
    const latestVersion = (rel.tag_name || '').replace(/^v/, '');
    const hasUpdate = latestVersion !== '' && latestVersion !== currentVersion;

    const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
    const wantSuffix = process.platform === 'darwin' ? `mac-${arch}.dmg` : `win-x64.exe`;
    const asset = rel.assets.find((a) => a.name.endsWith(wantSuffix));

    return {
      hasUpdate,
      currentVersion,
      latestVersion,
      releaseUrl: rel.html_url,
      assetName: asset?.name || '',
      assetUrl: token ? asset?.url || '' : asset?.browser_download_url || '',
      browserUrl: asset?.browser_download_url || rel.html_url,
    };
  });

  ipcMain.handle(
    'timcontrol:install-update',
    async (_ev, opts: { assetUrl: string; browserUrl: string; assetName: string; token?: string }) => {
      if (!opts.assetUrl) {
        await shell.openExternal(opts.browserUrl);
        return { ok: true, message: '已在浏览器打开发布页面' };
      }

      const headers: Record<string, string> = {
        'User-Agent': `TimControl/${app.getVersion()}`,
      };
      if (opts.token) {
        headers.Authorization = `Bearer ${opts.token.trim()}`;
        headers.Accept = 'application/octet-stream';
      }

      const resp = await fetch(opts.assetUrl, { headers, redirect: 'follow' });
      if (!resp.ok) {
        throw new Error(`下载更新包失败 (HTTP ${resp.status})`);
      }
      const buf = Buffer.from(await resp.arrayBuffer());

      if (process.platform === 'darwin') {
        const tmpDmg = path.join(os.tmpdir(), `timcontrol-update-${Date.now()}.dmg`);
        const mntDir = path.join(os.tmpdir(), `timcontrol-mnt-${Date.now()}`);
        fs.writeFileSync(tmpDmg, buf);
        fs.mkdirSync(mntDir, { recursive: true });
        try {
          await execFileAsync('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mntDir, tmpDmg]);
          const srcApp = path.join(mntDir, 'TimControl.app');
          const dstApp = '/Applications/TimControl.app';
          await execFileAsync('rm', ['-rf', dstApp]);
          await execFileAsync('cp', ['-R', srcApp, dstApp]);
          await execFileAsync('xattr', ['-cr', dstApp]).catch(() => {});
        } finally {
          await execFileAsync('hdiutil', ['detach', mntDir, '-force']).catch(() => {});
          fs.rmSync(tmpDmg, { force: true });
          fs.rmSync(mntDir, { recursive: true, force: true });
        }
        // Relaunch updated app cleanly
        execFile('open', ['-n', '/Applications/TimControl.app']);
        setTimeout(() => app.quit(), 600);
        return { ok: true, message: '已安装最新版本，正在重启 TimControl...' };
      }

      // Windows portable client: download to Downloads folder and reveal
      const dlDir = app.getPath('downloads');
      const outPath = path.join(dlDir, opts.assetName || 'TimControl-latest.exe');
      fs.writeFileSync(outPath, buf);
      shell.showItemInFolder(outPath);
      return { ok: true, message: `新版客户端已下载到: ${outPath}` };
    }
  );

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
