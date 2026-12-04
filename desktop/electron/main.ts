import { app, BrowserWindow, clipboard, ipcMain, Menu, shell } from 'electron';
import dgram from 'node:dgram';
import os from 'node:os';
import path from 'node:path';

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
