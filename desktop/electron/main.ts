import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, safeStorage, session, shell } from 'electron';
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import WebSocket from 'ws';

const execFileAsync = promisify(execFile);
const DEFAULT_GITHUB_REPO = 'wwintj/wangcontrol';

function normalizeRepo(repo?: string): string {
  const clean = (repo || '').trim();
  if (!clean) return DEFAULT_GITHUB_REPO;
  const lower = clean.toLowerCase();
  if (lower === 'ww7argentina-debug/timcontrol' || lower === 'wwintj/timcontrol') {
    return DEFAULT_GITHUB_REPO;
  }
  return clean;
}

// One-time zero-loss migration from legacy TimControl Electron userData directory
// (macOS: ~/Library/Application Support/TimControl -> WangControl,
//  Windows: %APPDATA%\TimControl -> WangControl) before Chromium opens LevelDB.
function migrateLegacyUserData() {
  try {
    const appData = app.getPath('appData');
    const currentUserData = app.getPath('userData');
    const targetLS = path.join(currentUserData, 'Local Storage');
    if (fs.existsSync(targetLS)) {
      try {
        if (fs.readdirSync(targetLS).length > 0) return;
      } catch {
        return;
      }
    }
    const candidates = [
      path.join(appData, 'TimControl'),
      path.join(appData, 'timcontrol-desktop'),
    ];
    for (const legacyDir of candidates) {
      if (path.resolve(legacyDir) === path.resolve(currentUserData)) continue;
      const legacyLS = path.join(legacyDir, 'Local Storage');
      if (fs.existsSync(legacyLS)) {
        fs.mkdirSync(currentUserData, { recursive: true });
        fs.cpSync(legacyLS, targetLS, { recursive: true });
        console.log(`[wangcontrol] Migrated legacy Local Storage from ${legacyDir} -> ${currentUserData}`);
        return;
      }
    }
  } catch (err) {
    console.warn('[wangcontrol] Legacy userData migration skipped:', err);
  }
}

migrateLegacyUserData();

let mainWindow: BrowserWindow | null = null;
const webuiPopups = new Set<BrowserWindow>();
const mainSockets = new Map<number, { ws: WebSocket; sender: Electron.WebContents }>();
let nextSocketId = 1;

const tunnelServers = new Map<
  string,
  { server: net.Server; target: string; localPort: number; sender: Electron.WebContents }
>();
const tunnelStreams = new Map<
  number,
  { socket: net.Socket; ruleId: string; sender: Electron.WebContents }
>();
let nextTunnelStreamId = 1;

function stopTunnelRule(ruleId: string) {
  const srv = tunnelServers.get(ruleId);
  if (srv) {
    tunnelServers.delete(ruleId);
    try {
      srv.server.close();
    } catch {
      // ignore
    }
  }
  for (const [sid, st] of tunnelStreams.entries()) {
    if (st.ruleId === ruleId) {
      tunnelStreams.delete(sid);
      try {
        st.socket.destroy();
      } catch {
        // ignore
      }
    }
  }
}

function closeSocketsForSender(sender: Electron.WebContents) {
  for (const [id, entry] of mainSockets.entries()) {
    if (entry.sender === sender) {
      mainSockets.delete(id);
      try {
        entry.ws.terminate();
      } catch {
        // ignore
      }
    }
  }
  for (const [ruleId, srv] of tunnelServers.entries()) {
    if (srv.sender === sender) {
      stopTunnelRule(ruleId);
    }
  }
  for (const [sid, st] of tunnelStreams.entries()) {
    if (st.sender === sender) {
      tunnelStreams.delete(sid);
      try {
        st.socket.destroy();
      } catch {
        // ignore
      }
    }
  }
}

function createWindow() {
  const isMac = process.platform === 'darwin';
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: '#0b0f17',
    title: 'WANG Control',
    icon: path.join(__dirname, '../dist/icon.png'),
    titleBarStyle: isMac ? 'hiddenInset' : 'default',
    trafficLightPosition: isMac ? { x: 16, y: 15 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true,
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

  // Harden embedded <webview> guests used for Unraid / Router LAN WebUI tunnels:
  // enforce strict isolation (no preload, no Node.js) and bypass system proxy so 127.0.0.1
  // loopback tunnels never get hijacked by Clash / Surge / Mihomo on macOS!
  mainWindow.webContents.on('will-attach-webview', (_event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    if (params.partition && params.partition.startsWith('persist:webui-')) {
      void session.fromPartition(params.partition).setProxy({ mode: 'direct' }).catch(() => {});
    }
    // Only allow loading our own local loopback E2EE tunnel addresses
    if (params.src && !/^https?:\/\/127\.0\.0\.1:\d+(\/.*)?$/i.test(params.src)) {
      params.src = 'about:blank';
    }
  });

  // Only tear down main-process sockets & tunnels when the MAIN renderer document itself
  // navigates/reloads — NEVER on subframe / embedded <webview> GuestView navigations!
  mainWindow.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument && mainWindow) {
      closeSocketsForSender(mainWindow.webContents);
    }
  });

  mainWindow.on('enter-full-screen', () => {
    mainWindow?.webContents.send('wangcontrol:fullscreen-changed', true);
  });

  mainWindow.on('leave-full-screen', () => {
    mainWindow?.webContents.send('wangcontrol:fullscreen-changed', false);
  });

  mainWindow.on('closed', () => {
    for (const [id, entry] of mainSockets.entries()) {
      mainSockets.delete(id);
      try {
        entry.ws.terminate();
      } catch {
        // ignore
      }
    }
    for (const ruleId of Array.from(tunnelServers.keys())) {
      stopTunnelRule(ruleId);
    }
    for (const pop of Array.from(webuiPopups)) {
      webuiPopups.delete(pop);
      try {
        if (!pop.isDestroyed()) pop.close();
      } catch {
        // ignore
      }
    }
    mainWindow = null;
  });
}

interface LocalSubnet {
  iface: string;
  ip: string;
  prefix3: string; // e.g. "192.168.8"
  broadcast: string;
}

function computePhysicalNetworkSignature(): string {
  const ifaces = os.networkInterfaces();
  const entries: string[] = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!addrs || isVirtualInterfaceName(name)) continue;
    for (const a of addrs) {
      if (a.internal || a.family !== 'IPv4' || !a.address || a.address.startsWith('169.254.')) continue;
      entries.push(`${name}=${a.address}`);
    }
  }
  entries.sort();
  return entries.join(',');
}

function isVirtualInterfaceName(name: string): boolean {
  const lname = name.toLowerCase();
  return (
    lname.startsWith('utun') ||
    lname.startsWith('tun') ||
    lname.startsWith('tap') ||
    lname.startsWith('awdl') ||
    lname.startsWith('llw') ||
    lname.startsWith('docker') ||
    lname.startsWith('veth') ||
    lname.startsWith('br-') ||
    lname.startsWith('bridge') ||
    lname.startsWith('vnic') ||
    lname.startsWith('vmnet') ||
    lname.startsWith('virbr') ||
    lname.startsWith('vboxnet') ||
    lname.startsWith('feth') ||
    lname.startsWith('anpi') ||
    lname.startsWith('gif') ||
    lname.startsWith('stf') ||
    lname.includes('tailscale') ||
    lname.includes('zerotier') ||
    lname.includes('wintun') ||
    lname.includes('mihomo') ||
    lname.includes('clash') ||
    lname.includes('wsl') ||
    lname.includes('hyper-v') ||
    lname.includes('default switch') ||
    lname.includes('loopback')
  );
}

function interfacePriority(name: string): number {
  const lname = name.toLowerCase();
  if (lname === 'en0' || lname === 'eth0' || lname === 'wlan0') return 0;
  if (lname === 'en1' || lname.startsWith('en') || lname.startsWith('eth') || lname.startsWith('wl')) return 1;
  if (lname.includes('wi-fi') || lname.includes('wifi') || lname.includes('ethernet') || lname.includes('以太网')) return 1;
  return 2;
}

function isPrivateIPv4(ipStr: string): boolean {
  const ip = ipStr.split('.').map(Number);
  if (ip.length !== 4 || ip.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if ((ip[0] === 169 && ip[1] === 254) || (ip[0] === 198 && (ip[1] === 18 || ip[1] === 19))) return false;
  return (
    ip[0] === 10 ||
    (ip[0] === 172 && ip[1] >= 16 && ip[1] <= 31) ||
    (ip[0] === 192 && ip[1] === 168)
  );
}

function getRealLANSubnets(): LocalSubnet[] {
  const subnets: LocalSubnet[] = [];
  const seenPrefix = new Set<string>();
  const ifaces = os.networkInterfaces();

  const sortedIfaces = Object.entries(ifaces).sort(([a], [b]) => {
    const pa = interfacePriority(a);
    const pb = interfacePriority(b);
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });

  for (const [name, entries] of sortedIfaces) {
    if (!entries) continue;
    if (isVirtualInterfaceName(name)) continue;
    for (const info of entries) {
      if (info.family !== 'IPv4' || info.internal || !info.address || !info.netmask) continue;
      if (!isPrivateIPv4(info.address)) continue;
      const ip = info.address.split('.').map(Number);
      const mask = info.netmask.split('.').map(Number);
      if (ip.length !== 4 || mask.length !== 4) continue;

      const prefix3 = `${ip[0]}.${ip[1]}.${ip[2]}`;
      if (seenPrefix.has(prefix3)) continue;
      seenPrefix.add(prefix3);
      const bcast = ip.map((v, i) => v | (~mask[i] & 255)).join('.');
      subnets.push({ iface: name, ip: info.address, prefix3, broadcast: bcast });
    }
  }
  return subnets;
}

interface KnownLanTarget {
  ip: string;
  port?: number;
}

async function probeAgentHTTP(ip: string, port = 17890, timeoutMs = 600): Promise<Record<string, unknown> | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(`http://${ip}:${port}/health`, { signal: ctrl.signal });
    if (!resp.ok) return null;
    const dev = (await resp.json()) as Record<string, unknown>;
    if (dev && typeof dev.id === 'string') {
      const ips = Array.isArray(dev.lan_ips) ? (dev.lan_ips as string[]) : [];
      if (!ips.includes(ip)) ips.unshift(ip);
      dev.lan_ips = ips;
      dev.online = true;
      return dev;
    }
  } catch {
    // host not running WANG Control Agent
  } finally {
    clearTimeout(timer);
  }
  return null;
}

async function probeKnownLanTargets(
  knownTargets: KnownLanTarget[],
  found: Map<string, Record<string, unknown>>
): Promise<void> {
  if (!Array.isArray(knownTargets) || knownTargets.length === 0) return;
  const seen = new Set<string>();
  const valid: Array<{ ip: string; port: number }> = [];
  for (const t of knownTargets) {
    const ip = typeof t?.ip === 'string' ? t.ip.trim() : '';
    const port = typeof t?.port === 'number' && t.port > 0 && t.port <= 65535 ? t.port : 17890;
    if (!ip || !isPrivateIPv4(ip)) continue;
    const key = `${ip}:${port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push({ ip, port });
  }
  await Promise.all(
    valid.map(async ({ ip, port }) => {
      const dev = await probeAgentHTTP(ip, port, 750);
      if (dev && typeof dev.id === 'string') {
        found.set(dev.id, dev);
      }
    })
  );
}

async function sweepSubnetsHTTP(subnets: LocalSubnet[], found: Map<string, Record<string, unknown>>): Promise<void> {
  const targets: string[] = [];
  for (const s of subnets.slice(0, 2)) {
    for (let i = 1; i <= 254; i++) {
      targets.push(`${s.prefix3}.${i}`);
    }
  }
  targets.push('127.0.0.1');

  const concurrency = 64;
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, targets.length) }, async () => {
    while (idx < targets.length) {
      const ip = targets[idx++];
      const dev = await probeAgentHTTP(ip, 17890, 550);
      if (dev && typeof dev.id === 'string') {
        found.set(dev.id, dev);
      }
    }
  });
  await Promise.all(workers);
}

function udpBroadcastDiscover(
  subnets: LocalSubnet[],
  found: Map<string, Record<string, unknown>>,
  timeoutMs = 1300
): Promise<void> {
  return new Promise((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      try {
        sock.close();
      } catch {
        // ignore
      }
      resolve();
    };

    const timer = setTimeout(finish, timeoutMs);

    // Do NOT abort early on single-target macOS EHOSTUNREACH/EACCES errors!
    sock.on('error', () => {
      // keep socket alive for other broadcast targets
    });

    sock.on('message', (msg, rinfo) => {
      try {
        const dev = JSON.parse(msg.toString('utf8')) as Record<string, unknown>;
        if (dev && typeof dev.id === 'string') {
          const ips = Array.isArray(dev.lan_ips) ? (dev.lan_ips as string[]) : [];
          if (!ips.includes(rinfo.address)) ips.unshift(rinfo.address);
          dev.lan_ips = ips;
          dev.online = true;
          found.set(dev.id, dev);
        }
      } catch {
        // ignore malformed packets
      }
    });

    const targets = Array.from(
      new Set([...subnets.map((s) => s.broadcast), '255.255.255.255', '127.0.0.1'])
    );

    const sendAll = () => {
      // Send both new and legacy discovery beacons so v1.0.0 discovers both v1.x and v0.6.x agents on LAN
      const payloads = [Buffer.from('WANGCONTROL_DISCOVER'), Buffer.from('TIMCONTROL_DISCOVER')];
      for (const target of targets) {
        for (const payload of payloads) {
          try {
            sock.send(payload, 0, payload.length, 17891, target, () => {
              // ignore individual target send errors (common on macOS multi-interface / VPN)
            });
          } catch {
            // ignore
          }
        }
      }
      // On macOS 15 Sequoia, sending a standard mDNS PTR query for _wangcontrol._tcp.local
      // to 224.0.0.251:5353 triggers the OS "Allow Local Network" prompt and registers
      // WANG Control cleanly in System Settings -> Privacy & Security -> Local Network!
      if (process.platform === 'darwin') {
        const mdnsQuery = Buffer.from([
          0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
          12, ...Buffer.from('_wangcontrol'),
          4, ...Buffer.from('_tcp'),
          5, ...Buffer.from('local'),
          0x00,
          0x00, 0x0c, // QTYPE = PTR
          0x00, 0x01, // QCLASS = IN
        ]);
        try {
          sock.send(mdnsQuery, 0, mdnsQuery.length, 5353, '224.0.0.251', () => {});
        } catch {
          // ignore
        }
      }
    };

    try {
      sock.bind(0, () => {
        try {
          sock.setBroadcast(true);
        } catch {
          // ignore
        }
        sendAll();
        setTimeout(sendAll, 350);
      });
    } catch {
      clearTimeout(timer);
      finish();
    }
  });
}

async function discoverLANDevices(
  knownTargets: KnownLanTarget[] = []
): Promise<{ devices: unknown[]; subnets: string[] }> {
  const subnets = getRealLANSubnets();
  const found = new Map<string, Record<string, unknown>>();
  // Race UDP broadcast, direct probe of known relay-reported LAN IPs, AND parallel /24 HTTP sweep
  await Promise.all([
    udpBroadcastDiscover(subnets, found, 1300),
    probeKnownLanTargets(knownTargets, found),
    sweepSubnetsHTTP(subnets, found),
  ]);
  return {
    devices: Array.from(found.values()),
    subnets: subnets.map((s) => `${s.prefix3}.0/24`),
  };
}

interface LocalLanMediumInfo {
  medium: 'wifi' | 'ethernet' | 'unknown';
  iface: string;
  portName: string;
}

interface LanHostProbeResult {
  reachable: boolean;
  rttMs: number | null;
  exactMs: number | null;
  localMedium: 'wifi' | 'ethernet' | 'unknown';
  localIface: string;
  localPortName: string;
  telemetry?: unknown;
}

let macHardwarePortsCache: { map: Map<string, string>; expiresAt: number } | null = null;

async function getMacHardwarePortMap(): Promise<Map<string, string>> {
  const now = Date.now();
  if (macHardwarePortsCache && now < macHardwarePortsCache.expiresAt) {
    return macHardwarePortsCache.map;
  }
  const map = new Map<string, string>();
  try {
    const { stdout } = await execFileAsync('networksetup', ['-listallhardwareports'], { timeout: 2500 });
    let currentPort = '';
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      const pm = line.match(/^Hardware Port:\s*(.+)$/i);
      if (pm) {
        currentPort = pm[1].trim();
        continue;
      }
      const dm = line.match(/^Device:\s*(\S+)$/i);
      if (dm && currentPort) {
        map.set(dm[1].trim(), currentPort);
        currentPort = '';
      }
    }
  } catch {
    // ignore
  }
  macHardwarePortsCache = { map, expiresAt: now + 15000 };
  return map;
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    acc = ((acc << 8) | n) >>> 0;
  }
  return acc;
}

// Ask the OS kernel routing table (via zero-packet UDP connect) which local IPv4 source address
// reaches targetIp. Works identically on macOS, Windows, and Linux even when both Wi-Fi & Ethernet are active.
function resolveLocalSourceIPv4(targetIp: string): Promise<string | null> {
  return new Promise((resolve) => {
    const clean = (targetIp || '').trim();
    if (!clean || ipv4ToUint32(clean) === null) {
      resolve(null);
      return;
    }
    let done = false;
    const finish = (ip: string | null) => {
      if (done) return;
      done = true;
      resolve(ip);
    };
    try {
      const sock = dgram.createSocket('udp4');
      sock.once('error', () => {
        try {
          sock.close();
        } catch {
          // ignore
        }
        finish(null);
      });
      sock.connect(17890, clean, () => {
        let localIp: string | null = null;
        try {
          const addr = sock.address();
          if (addr && typeof addr.address === 'string' && addr.address !== '0.0.0.0') {
            localIp = addr.address;
          }
        } catch {
          // ignore
        }
        try {
          sock.close();
        } catch {
          // ignore
        }
        finish(localIp);
      });
    } catch {
      finish(null);
    }
  });
}

function classifyAdapterName(name: string): 'wifi' | 'ethernet' | 'unknown' {
  const low = (name || '').toLowerCase();
  if (!low) return 'unknown';
  if (/wi-?fi|airport|wlan|wireless|无线|802\.11/.test(low)) return 'wifi';
  if (/ethernet|以太网|本地连接|\blan\b|thunderbolt|usb.*(?:10\/|100|1000|2\.5|5g|net|lan|eth)|ax88|realtek|asix|r815|gbe|bridge/.test(low)) {
    return 'ethernet';
  }
  return 'unknown';
}

async function detectLocalLanMedium(targetIp?: string): Promise<LocalLanMediumInfo> {
  const ifaces = os.networkInterfaces();
  let chosenIface = '';

  // 1. Kernel route lookup (most accurate when dual-homed Wi-Fi + Ethernet are both connected)
  if (targetIp) {
    const localIp = await resolveLocalSourceIPv4(targetIp);
    if (localIp) {
      for (const [name, addrs] of Object.entries(ifaces)) {
        if (!addrs || isVirtualInterfaceName(name)) continue;
        if (addrs.some((a) => !a.internal && a.family === 'IPv4' && a.address === localIp)) {
          chosenIface = name;
          break;
        }
      }
    }
  }

  // 2. Fallback: exact CIDR subnet match against targetIp
  if (!chosenIface && targetIp) {
    const targetInt = ipv4ToUint32(targetIp);
    if (targetInt !== null) {
      let bestMask = -1;
      for (const [name, addrs] of Object.entries(ifaces)) {
        if (!addrs || isVirtualInterfaceName(name)) continue;
        for (const a of addrs) {
          if (a.internal || a.family !== 'IPv4') continue;
          const ipInt = ipv4ToUint32(a.address);
          const maskInt = ipv4ToUint32(a.netmask);
          if (ipInt !== null && maskInt !== null && (ipInt & maskInt) === (targetInt & maskInt)) {
            if (maskInt > bestMask) {
              bestMask = maskInt;
              chosenIface = name;
            }
          }
        }
      }
    }
  }

  // 3. Fallback: highest-priority active private IPv4 interface
  if (!chosenIface) {
    const sorted = Object.entries(ifaces).sort(([a], [b]) => interfacePriority(a) - interfacePriority(b));
    for (const [name, addrs] of sorted) {
      if (!addrs || isVirtualInterfaceName(name)) continue;
      if (addrs.some((a) => !a.internal && a.family === 'IPv4' && isPrivateIPv4(a.address))) {
        chosenIface = name;
        break;
      }
    }
  }

  if (!chosenIface) {
    return { medium: 'unknown', iface: '', portName: '' };
  }

  if (process.platform === 'darwin') {
    const portMap = await getMacHardwarePortMap();
    const portName = portMap.get(chosenIface) || '';
    const medium = classifyAdapterName(portName);
    return { medium, iface: chosenIface, portName: portName || chosenIface };
  }

  if (process.platform === 'win32') {
    const medium = classifyAdapterName(chosenIface);
    return { medium, iface: chosenIface, portName: chosenIface };
  }

  // Linux
  const sysBase = path.join('/sys/class/net', chosenIface);
  let medium: 'wifi' | 'ethernet' | 'unknown' = 'unknown';
  if (fs.existsSync(path.join(sysBase, 'wireless')) || fs.existsSync(path.join(sysBase, 'phy80211'))) {
    medium = 'wifi';
  } else if (/^(wlan|wlp)/i.test(chosenIface)) {
    medium = 'wifi';
  } else if (/^(eth|enp|ens|eno|em)/i.test(chosenIface)) {
    medium = 'ethernet';
  }
  return { medium, iface: chosenIface, portName: chosenIface };
}

function measureTcp4Rtt(ip: string, port: number, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ms: number | null) => {
      if (settled) return;
      settled = true;
      resolve(ms);
    };
    const startNs = process.hrtime.bigint();
    const sock = net.createConnection({ host: ip, port, family: 4 });
    const timer = setTimeout(() => {
      sock.destroy();
      finish(null);
    }, timeoutMs);
    sock.once('connect', () => {
      clearTimeout(timer);
      const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      sock.destroy();
      finish(elapsedMs);
    });
    sock.once('error', () => {
      clearTimeout(timer);
      sock.destroy();
      finish(null);
    });
  });
}

function fetchLanHealthDirect(ip: string, port: number, timeoutMs: number): Promise<unknown | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: unknown | undefined) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.request(
      {
        host: ip,
        port,
        path: '/health',
        method: 'GET',
        family: 4,
        agent: false,
        timeout: timeoutMs,
      },
      (res) => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          finish(undefined);
          return;
        }
        const chunks: Buffer[] = [];
        let totalLen = 0;
        res.on('data', (c: Buffer) => {
          totalLen += c.length;
          if (totalLen <= 512 * 1024) chunks.push(c);
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { telemetry?: unknown };
            finish(parsed?.telemetry);
          } catch {
            finish(undefined);
          }
        });
        res.on('error', () => finish(undefined));
      }
    );
    req.on('timeout', () => {
      req.destroy();
      finish(undefined);
    });
    req.on('error', () => finish(undefined));
    req.end();
  });
}

async function probeLanHost(ip: string, port = 17890, timeoutMs = 1800): Promise<LanHostProbeResult> {
  const cleanIp = (ip || '').trim();
  const safePort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 17890;
  const safeTimeout = Math.max(400, Math.min(5000, Number(timeoutMs) || 1800));
  const [mediumInfo, rawMs] = await Promise.all([
    detectLocalLanMedium(cleanIp),
    cleanIp ? measureTcp4Rtt(cleanIp, safePort, safeTimeout) : Promise.resolve(null),
  ]);
  if (rawMs === null) {
    return {
      reachable: false,
      rttMs: null,
      exactMs: null,
      localMedium: mediumInfo.medium,
      localIface: mediumInfo.iface,
      localPortName: mediumInfo.portName,
    };
  }
  const telemetry = await fetchLanHealthDirect(cleanIp, safePort, safeTimeout);
  return {
    reachable: true,
    rttMs: Math.max(1, Math.round(rawMs)),
    exactMs: Math.round(rawMs * 10) / 10,
    localMedium: mediumInfo.medium,
    localIface: mediumInfo.iface,
    localPortName: mediumInfo.portName,
    telemetry,
  };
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

  ipcMain.handle('wangcontrol:discover-lan', async (_ev, knownTargets?: KnownLanTarget[]) =>
    discoverLANDevices(Array.isArray(knownTargets) ? knownTargets : [])
  );

  ipcMain.handle(
    'wangcontrol:probe-lan-host',
    async (_ev, ip: string, port = 17890, timeoutMs = 1800) => probeLanHost(ip, port, timeoutMs)
  );

  ipcMain.handle('wangcontrol:get-lan-medium', async (_ev, targetIp?: string) =>
    detectLocalLanMedium(targetIp)
  );

  // Direct Node.js WebSocket bridge in Main Process:
  // Bypasses macOS System Proxy (Clash/Surge/Mihomo) and Chromium Helper Local-Network restrictions
  // so LAN IPv4 & Public IPv6 direct connections work with 100% reliability!
  ipcMain.handle('wangcontrol:ws-open', (ev, url: string, timeoutMs = 4000) => {
    const sender = ev.sender;
    return new Promise<{ id: number }>((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(url, {
        handshakeTimeout: timeoutMs,
        perMessageDeflate: false,
      });

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.terminate();
          } catch {
            // ignore
          }
          reject(new Error(`连接超时 (${url})`));
        }
      }, timeoutMs);

      ws.once('open', () => {
        if (settled) {
          ws.terminate();
          return;
        }
        settled = true;
        clearTimeout(timer);

        // Disable Nagle's algorithm so mouse moves, keystrokes, and ping packets flush immediately on LAN
        const rawSock = (ws as unknown as { _socket?: { setNoDelay?: (v: boolean) => void } })._socket;
        try {
          rawSock?.setNoDelay?.(true);
        } catch {
          // ignore
        }

        const id = nextSocketId++;
        mainSockets.set(id, { ws, sender });

        ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
          if (sender.isDestroyed()) {
            mainSockets.delete(id);
            ws.terminate();
            return;
          }
          if (isBinary) {
            const buf = Buffer.isBuffer(data)
              ? data
              : Array.isArray(data)
                ? Buffer.concat(data)
                : Buffer.from(data);
            // Pass a zero-copy Uint8Array view directly to synchronous structured-clone IPC (halves 60~120fps heap churn)
            const view = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
            sender.send('wangcontrol:ws-event', { id, type: 'binary', binary: view });
          } else {
            sender.send('wangcontrol:ws-event', { id, type: 'text', text: data.toString() });
          }
        });

        ws.on('close', (code, reasonBuf) => {
          mainSockets.delete(id);
          if (!sender.isDestroyed()) {
            sender.send('wangcontrol:ws-event', {
              id,
              type: 'close',
              reason: reasonBuf?.toString() || String(code),
            });
          }
        });

        ws.on('error', () => {
          // close event follows immediately
        });

        resolve({ id });
      });

      ws.once('error', (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`无法连接 ${url}: ${err.message}`));
        }
      });

      ws.once('close', (code: number) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`连接被关闭 ${url} (code ${code})`));
        }
      });
    });
  });

  ipcMain.on('wangcontrol:ws-send-text', (_ev, id: number, text: string) => {
    const entry = mainSockets.get(id);
    if (entry && entry.ws.readyState === WebSocket.OPEN) {
      try {
        entry.ws.send(text);
      } catch {
        // ignore
      }
    }
  });

  // Local 127.0.0.1-only TCP Port-Forwarding bridge for E2EE LAN WebUI Tunneling
  // (e.g. open friend's Unraid WebUI, iKuai/OpenWrt router, optical modem, or Docker WebUI locally!)
  ipcMain.handle(
    'wangcontrol:tunnel-listen',
    (ev, opts: { ruleId: string; target: string; preferredLocalPort?: number }) => {
      const sender = ev.sender;
      const ruleId = String(opts?.ruleId || '').trim();
      const target = String(opts?.target || '').trim();
      if (!ruleId || !target) {
        return Promise.resolve({ ok: false, error: '无效的穿透规则参数' });
      }
      stopTunnelRule(ruleId);

      const bindOnPort = (port: number): Promise<{ ok: boolean; localPort?: number; error?: string }> =>
        new Promise((resolve) => {
          const server = net.createServer((sock) => {
            sock.setNoDelay(true);
            sock.pause();
            const streamId = nextTunnelStreamId++;
            tunnelStreams.set(streamId, { socket: sock, ruleId, sender });

            if (!sender.isDestroyed()) {
              sender.send('wangcontrol:tunnel-event', {
                type: 'open',
                ruleId,
                streamId,
                target,
              });
            }

            sock.on('data', (chunk: Buffer) => {
              if (sender.isDestroyed()) {
                sock.destroy();
                return;
              }
              // Slice into <= 32KB binary frames matching Go tunnel buffer size
              const maxChunk = 32 * 1024;
              for (let off = 0; off < chunk.length; off += maxChunk) {
                const sub = chunk.subarray(off, Math.min(off + maxChunk, chunk.length));
                const copy = new Uint8Array(sub.byteLength);
                copy.set(sub);
                sender.send('wangcontrol:tunnel-event', {
                  type: 'data',
                  ruleId,
                  streamId,
                  binary: copy,
                });
              }
            });

            const onEnd = () => {
              if (!tunnelStreams.has(streamId)) return;
              tunnelStreams.delete(streamId);
              if (!sender.isDestroyed()) {
                sender.send('wangcontrol:tunnel-event', {
                  type: 'close',
                  ruleId,
                  streamId,
                });
              }
            };
            sock.on('close', onEnd);
            sock.on('error', () => {
              // close follows immediately
            });
          });

          server.once('error', (err: NodeJS.ErrnoException) => {
            try {
              server.close();
            } catch {
              // ignore
            }
            resolve({ ok: false, error: err.message });
          });

          // Bind strictly to 127.0.0.1 loopback so only this local controller machine can reach the tunnel
          server.listen(port, '127.0.0.1', () => {
            const addr = server.address();
            const boundPort = typeof addr === 'object' && addr ? addr.port : port;
            tunnelServers.set(ruleId, { server, target, localPort: boundPort, sender });
            resolve({ ok: true, localPort: boundPort });
          });
        });

      const pref =
        opts.preferredLocalPort && opts.preferredLocalPort >= 1024 && opts.preferredLocalPort <= 65535
          ? opts.preferredLocalPort
          : 0;
      return bindOnPort(pref).then((res) => (res.ok || pref === 0 ? res : bindOnPort(0)));
    }
  );

  ipcMain.on('wangcontrol:tunnel-ready', (_ev, streamId: number, ok: boolean) => {
    const st = tunnelStreams.get(streamId);
    if (!st) return;
    if (ok) {
      st.socket.resume();
    } else {
      tunnelStreams.delete(streamId);
      try {
        st.socket.destroy();
      } catch {
        // ignore
      }
    }
  });

  ipcMain.on('wangcontrol:tunnel-write', (_ev, streamId: number, data: Uint8Array) => {
    const st = tunnelStreams.get(streamId);
    if (!st || st.socket.destroyed) return;
    try {
      st.socket.write(Buffer.from(data));
    } catch {
      // ignore
    }
  });

  ipcMain.on('wangcontrol:tunnel-close-stream', (_ev, streamId: number) => {
    const st = tunnelStreams.get(streamId);
    if (!st) return;
    tunnelStreams.delete(streamId);
    try {
      st.socket.end();
      setTimeout(() => {
        if (!st.socket.destroyed) st.socket.destroy();
      }, 250);
    } catch {
      // ignore
    }
  });

  ipcMain.handle('wangcontrol:tunnel-stop', (_ev, ruleId: string) => {
    stopTunnelRule(String(ruleId || ''));
    return { ok: true };
  });

  ipcMain.handle('wangcontrol:open-local-url', async (_ev, rawUrl: string) => {
    const u = String(rawUrl || '').trim();
    if (!/^https?:\/\/127\.0\.0\.1:\d+(\/.*)?$/i.test(u)) {
      return { ok: false, error: '仅允许打开本机 127.0.0.1 穿透地址' };
    }
    try {
      await shell.openExternal(u);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle('wangcontrol:open-external-url', async (_ev, rawUrl: string) => {
    const u = String(rawUrl || '').trim();
    if (!/^https:\/\//i.test(u)) {
      return { ok: false, error: '仅允许打开 HTTPS 外部链接' };
    }
    try {
      await shell.openExternal(u);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle('wangcontrol:get-hostname', () => {
    try {
      return os.hostname() || '';
    } catch {
      return '';
    }
  });

  // --- E2EE Vault Secure Secret Storage ---
  // Windows: native DPAPI via Electron safeStorage (user-bound, zero prompts across upgrades).
  // macOS/Linux: hardware-bound AES-256-GCM (IOPlatformUUID / machine-id + 0600 per-install salt),
  // avoiding ad-hoc signature CDHash Keychain prompts on every upgrade while seamlessly migrating legacy records once.
  type SecureSecretRecord =
    | { enc: 'hw-v1'; iv: string; tag: string; data: string }
    | { enc: boolean; data: string };

  const useHardwareBoundStore = process.platform !== 'win32';
  const secureStorePath = () => path.join(app.getPath('userData'), 'vault-secure.json');
  const secureSecretCache = new Map<string, string>();
  let secureCacheHydrated = false;
  let cachedHardwareKey: Buffer | null = null;
  let legacyKeychainAborted = false;

  const getHardwareMachineID = (): string => {
    if (process.platform === 'darwin') {
      try {
        const out = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], {
          encoding: 'utf8',
          timeout: 2500,
        });
        const m = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
        if (m && m[1]) return m[1].trim();
      } catch {
        // fallback below
      }
    } else if (process.platform === 'linux') {
      for (const p of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try {
          const id = fs.readFileSync(p, 'utf8').trim();
          if (id) return id;
        } catch {
          // continue
        }
      }
    }
    return `${os.hostname()}:${os.userInfo().username}:${app.getPath('userData')}`;
  };

  const getHardwareCipherKey = (): Buffer => {
    if (cachedHardwareKey) return cachedHardwareKey;
    const saltPath = path.join(app.getPath('userData'), 'vault-hw-salt.bin');
    let salt: Buffer;
    try {
      const existing = fs.readFileSync(saltPath);
      if (existing.length >= 32) {
        salt = existing.subarray(0, 32);
      } else {
        salt = crypto.randomBytes(32);
        fs.mkdirSync(path.dirname(saltPath), { recursive: true });
        fs.writeFileSync(saltPath, salt, { mode: 0o600 });
      }
    } catch {
      salt = crypto.randomBytes(32);
      fs.mkdirSync(path.dirname(saltPath), { recursive: true });
      fs.writeFileSync(saltPath, salt, { mode: 0o600 });
    }
    const material = `wangcontrol-hw-v1|${getHardwareMachineID()}|${os.userInfo().username}|${app.getPath('userData')}`;
    cachedHardwareKey = crypto.pbkdf2Sync(material, salt, 100000, 32, 'sha256');
    return cachedHardwareKey;
  };

  const encryptHardwareBound = (plaintext: string): SecureSecretRecord => {
    const key = getHardwareCipherKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      enc: 'hw-v1',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: enc.toString('base64'),
    };
  };

  const decryptHardwareBound = (rec: { enc: 'hw-v1'; iv: string; tag: string; data: string }): string => {
    const key = getHardwareCipherKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(rec.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(rec.tag, 'base64'));
    const dec = Buffer.concat([decipher.update(Buffer.from(rec.data, 'base64')), decipher.final()]);
    return dec.toString('utf8');
  };

  const readSecureMap = (): Record<string, SecureSecretRecord> => {
    try {
      const p = secureStorePath();
      if (!fs.existsSync(p)) return {};
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  };

  const writeSecureMap = (map: Record<string, SecureSecretRecord>) => {
    const p = secureStorePath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, p);
  };

  const hydrateSecureCache = () => {
    if (secureCacheHydrated) return;
    secureCacheHydrated = true;
    const map = readSecureMap();
    let dirty = false;

    for (const [k, rec] of Object.entries(map)) {
      if (!rec || !rec.data) continue;
      try {
        if (rec.enc === 'hw-v1') {
          secureSecretCache.set(k, decryptHardwareBound(rec));
          continue;
        }
        if (rec.enc === false) {
          const plain = Buffer.from(rec.data, 'base64').toString('utf8');
          secureSecretCache.set(k, plain);
          if (useHardwareBoundStore) {
            map[k] = encryptHardwareBound(plain);
            dirty = true;
          }
          continue;
        }
        if (rec.enc === true) {
          if (legacyKeychainAborted) continue;
          if (!safeStorage.isEncryptionAvailable()) continue;
          try {
            const plain = safeStorage.decryptString(Buffer.from(rec.data, 'base64'));
            secureSecretCache.set(k, plain);
            if (useHardwareBoundStore) {
              // One-time silent migration off macOS Keychain into hardware-bound AES-256-GCM
              map[k] = encryptHardwareBound(plain);
              dirty = true;
            }
          } catch {
            // Stop immediately if user cancelled/denied legacy Keychain access so we never prompt twice
            legacyKeychainAborted = true;
          }
        }
      } catch {
        // ignore corrupted individual entry
      }
    }

    if (dirty) {
      try {
        writeSecureMap(map);
      } catch {
        // non-fatal
      }
    }
  };

  const setSecureSecret = (key: string, value: string) => {
    hydrateSecureCache();
    const map = readSecureMap();
    if (useHardwareBoundStore) {
      map[key] = encryptHardwareBound(value);
    } else if (safeStorage.isEncryptionAvailable()) {
      map[key] = { enc: true, data: safeStorage.encryptString(value).toString('base64') };
    } else {
      map[key] = { enc: false, data: Buffer.from(value, 'utf8').toString('base64') };
    }
    writeSecureMap(map);
    secureSecretCache.set(key, value);
  };

  const getSecureSecret = (key: string): string => {
    hydrateSecureCache();
    return secureSecretCache.get(key) || '';
  };

  const delSecureSecret = (key: string) => {
    hydrateSecureCache();
    secureSecretCache.delete(key);
    const map = readSecureMap();
    if (key in map) {
      delete map[key];
      writeSecureMap(map);
    }
  };

  ipcMain.handle('wangcontrol:vault-secret-set', (_ev, key: string, value: string) => {
    try {
      setSecureSecret(String(key || ''), String(value || ''));
      return { ok: true, encrypted: useHardwareBoundStore || safeStorage.isEncryptionAvailable() };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle('wangcontrol:vault-secret-get', (_ev, key: string) => {
    return getSecureSecret(String(key || ''));
  });

  ipcMain.handle('wangcontrol:vault-secret-del', (_ev, key: string) => {
    try {
      delSecureSecret(String(key || ''));
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // --- Offline .wangvault Export/Import & Local Cloud Folder Auto-Mirror ---
  const MIRROR_FILE_NAME = 'wangcontrol-vault.wangvault';

  const detectDefaultCloudDir = (): string | undefined => {
    const home = os.homedir();
    const candidates =
      process.platform === 'darwin'
        ? [
            path.join(home, 'Library', 'CloudStorage'),
            path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs'),
            path.join(home, 'Desktop'),
          ]
        : [
            path.join(home, 'Google Drive'),
            path.join(home, 'OneDrive'),
            path.join(home, 'Desktop'),
          ];
    for (const dir of candidates) {
      try {
        if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
      } catch {
        // ignore
      }
    }
    return undefined;
  };

  ipcMain.handle('wangcontrol:vault-export-file', async (_ev, defaultName: string, content: string) => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const res = await dialog.showSaveDialog(win || undefined as unknown as BrowserWindow, {
      title: '导出端到端加密配置备份',
      defaultPath: defaultName || `wangcontrol-backup-${new Date().toISOString().slice(0, 10)}.wangvault`,
      filters: [{ name: 'WANG Control 加密配置库', extensions: ['wangvault', 'json'] }],
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    try {
      fs.writeFileSync(res.filePath, String(content || ''), { encoding: 'utf8', mode: 0o600 });
      return { ok: true, filePath: res.filePath };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle('wangcontrol:vault-import-file', async () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const res = await dialog.showOpenDialog(win || undefined as unknown as BrowserWindow, {
      title: '选择端到端加密配置备份文件',
      properties: ['openFile'],
      filters: [{ name: 'WANG Control 加密配置库', extensions: ['wangvault', 'json'] }],
    });
    if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
      return { ok: false, canceled: true };
    }
    try {
      const filePath = res.filePaths[0];
      const st = fs.statSync(filePath);
      if (st.size > 2 * 1024 * 1024) {
        return { ok: false, error: '备份文件体积过大（超过 2MB）' };
      }
      const content = fs.readFileSync(filePath, 'utf8');
      return { ok: true, filePath, content };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle('wangcontrol:vault-pick-mirror-dir', async () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const res = await dialog.showOpenDialog(win || undefined as unknown as BrowserWindow, {
      title: '选择自动备份目录（如 Google Drive / iCloud Drive / OneDrive）',
      defaultPath: detectDefaultCloudDir(),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths || res.filePaths.length === 0) {
      return { ok: false, canceled: true };
    }
    return { ok: true, dirPath: res.filePaths[0] };
  });

  ipcMain.handle('wangcontrol:vault-write-mirror', (_ev, dirPath: string, content: string) => {
    const dir = String(dirPath || '').trim();
    if (!dir) return { ok: false, error: '未选择备份目录' };
    try {
      fs.mkdirSync(dir, { recursive: true });
      const target = path.join(dir, MIRROR_FILE_NAME);
      const tmp = `${target}.tmp`;
      fs.writeFileSync(tmp, String(content || ''), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, target);
      return { ok: true, filePath: target };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle('wangcontrol:vault-read-mirror', (_ev, dirPath: string) => {
    const dir = String(dirPath || '').trim();
    if (!dir) return { ok: false, exists: false, error: '未选择备份目录' };
    try {
      const target = path.join(dir, MIRROR_FILE_NAME);
      if (!fs.existsSync(target)) {
        return { ok: true, exists: false };
      }
      const content = fs.readFileSync(target, 'utf8');
      return { ok: true, exists: true, filePath: target, content };
    } catch (e) {
      return { ok: false, exists: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // --- Google Drive OAuth2 (PKCE + Loopback) & drive.file Encrypted Vault Backup/Restore ---
  interface GDriveAuthRecord {
    clientId: string;
    clientSecret?: string;
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    email?: string;
  }

  const GDRIVE_AUTH_KEY = 'gdrive_oauth_v1';
  const GDRIVE_FILE_NAME = 'wangcontrol-vault.wangvault';

  const loadGDriveAuth = (): GDriveAuthRecord | null => {
    const raw = getSecureSecret(GDRIVE_AUTH_KEY);
    if (!raw) return null;
    try {
      const rec = JSON.parse(raw) as GDriveAuthRecord;
      return rec && rec.refreshToken && rec.clientId ? rec : null;
    } catch {
      return null;
    }
  };

  const saveGDriveAuth = (rec: GDriveAuthRecord) => {
    setSecureSecret(GDRIVE_AUTH_KEY, JSON.stringify(rec));
  };

  const ensureGDriveAccessToken = async (): Promise<{ accessToken: string; rec: GDriveAuthRecord }> => {
    const rec = loadGDriveAuth();
    if (!rec) {
      throw new Error('尚未登录 Google 账号');
    }
    if (rec.accessToken && rec.expiresAt > Date.now() + 60_000) {
      return { accessToken: rec.accessToken, rec };
    }
    const params = new URLSearchParams({
      client_id: rec.clientId,
      grant_type: 'refresh_token',
      refresh_token: rec.refreshToken,
    });
    if (rec.clientSecret) {
      params.set('client_secret', rec.clientSecret);
    }
    const resp = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    const data = (await resp.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!resp.ok || !data.access_token) {
      throw new Error(data.error_description || data.error || `刷新 Google 授权失败 (${resp.status})`);
    }
    const updated: GDriveAuthRecord = {
      ...rec,
      accessToken: data.access_token,
      expiresAt: Date.now() + (data.expires_in || 3500) * 1000,
    };
    saveGDriveAuth(updated);
    return { accessToken: updated.accessToken, rec: updated };
  };

  const findGDriveVaultFile = async (
    accessToken: string
  ): Promise<{ id: string; modifiedTime?: string } | null> => {
    const q = encodeURIComponent(`name='${GDRIVE_FILE_NAME}' and trashed=false`);
    const url = `https://www.googleapis.com/drive/v3/files?q=${q}&spaces=drive&fields=files(id,name,modifiedTime)&orderBy=modifiedTime%20desc&pageSize=1`;
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`查询 Google 云盘失败 (${resp.status}): ${txt.slice(0, 160)}`);
    }
    const data = (await resp.json()) as { files?: Array<{ id: string; modifiedTime?: string }> };
    if (data.files && data.files.length > 0) {
      return data.files[0];
    }
    return null;
  };

  ipcMain.handle('wangcontrol:gdrive-status', () => {
    const rec = loadGDriveAuth();
    return {
      connected: Boolean(rec),
      email: rec?.email || '',
      clientId: rec?.clientId || '',
    };
  });

  ipcMain.handle('wangcontrol:gdrive-disconnect', () => {
    delSecureSecret(GDRIVE_AUTH_KEY);
    return { ok: true };
  });

  ipcMain.handle(
    'wangcontrol:gdrive-auth',
    async (_ev, opts: { clientId: string; clientSecret?: string }) => {
      const clientId = String(opts?.clientId || '').trim();
      const clientSecret = String(opts?.clientSecret || '').trim();
      if (!clientId) {
        return { ok: false, error: '请先填写 Google OAuth 客户端 ID (Client ID)' };
      }

      const codeVerifier = crypto.randomBytes(32).toString('base64url');
      const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
      const state = crypto.randomBytes(16).toString('hex');

      return new Promise<{ ok: boolean; email?: string; error?: string }>((resolve) => {
        let finished = false;
        const done = (result: { ok: boolean; email?: string; error?: string }) => {
          if (finished) return;
          finished = true;
          clearTimeout(timeoutTimer);
          try {
            srv.close();
          } catch {
            // ignore
          }
          resolve(result);
        };

        const srv = http.createServer(async (req, res) => {
          try {
            const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
            if (reqUrl.pathname !== '/callback') {
              res.writeHead(404);
              res.end('Not found');
              return;
            }
            const errParam = reqUrl.searchParams.get('error');
            const gotState = reqUrl.searchParams.get('state');
            const code = reqUrl.searchParams.get('code');

            if (errParam) {
              res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
              res.end(
                '<!doctype html><meta charset="utf-8"><body style="background:#0b1120;color:#f8fafc;font-family:-apple-system,system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center"><h2>Google 授权已取消</h2><p style="color:#94a3b8">可以关闭此页面并返回 WANG Control。</p></div></body>'
              );
              done({ ok: false, error: `Google 授权未完成: ${errParam}` });
              return;
            }
            if (!code || gotState !== state) {
              res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
              res.end('Invalid OAuth state');
              done({ ok: false, error: 'OAuth 校验失败，请重试' });
              return;
            }

            const addr = srv.address();
            const port = typeof addr === 'object' && addr ? addr.port : 0;
            const redirectUri = `http://127.0.0.1:${port}/callback`;

            const tokenParams = new URLSearchParams({
              client_id: clientId,
              code,
              code_verifier: codeVerifier,
              grant_type: 'authorization_code',
              redirect_uri: redirectUri,
            });
            if (clientSecret) {
              tokenParams.set('client_secret', clientSecret);
            }
            const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: tokenParams.toString(),
            });
            const tokenData = (await tokenResp.json().catch(() => ({}))) as {
              access_token?: string;
              refresh_token?: string;
              expires_in?: number;
              error?: string;
              error_description?: string;
            };
            if (!tokenResp.ok || !tokenData.access_token) {
              res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
              res.end(
                '<!doctype html><meta charset="utf-8"><body style="background:#0b1120;color:#f8fafc;font-family:-apple-system,system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center"><h2>换取 Google 凭证失败</h2><p style="color:#f87171">请检查客户端 ID / 客户端密钥是否正确。</p></div></body>'
              );
              done({
                ok: false,
                error: tokenData.error_description || tokenData.error || `Google 返回 HTTP ${tokenResp.status}`,
              });
              return;
            }

            let email = '';
            try {
              const infoResp = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
                headers: { Authorization: `Bearer ${tokenData.access_token}` },
              });
              if (infoResp.ok) {
                const info = (await infoResp.json()) as { email?: string };
                email = info.email || '';
              }
            } catch {
              // optional
            }

            const prev = loadGDriveAuth();
            saveGDriveAuth({
              clientId,
              clientSecret: clientSecret || undefined,
              accessToken: tokenData.access_token,
              refreshToken: tokenData.refresh_token || prev?.refreshToken || '',
              expiresAt: Date.now() + (tokenData.expires_in || 3500) * 1000,
              email,
            });

            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(
              `<!doctype html><meta charset="utf-8"><body style="background:#0b1120;color:#f8fafc;font-family:-apple-system,system-ui,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div style="text-align:center;padding:28px 36px;border-radius:16px;background:rgba(30,41,59,0.7);border:1px solid rgba(148,163,184,0.2)"><h2 style="color:#34d399;margin:0 0 8px">Google 云盘授权成功</h2><p style="color:#cbd5e1;margin:0 0 6px">${email || '已连接 Google 账号'}</p><p style="color:#94a3b8;font-size:13px;margin:0">可以关闭此标签页并返回 WANG Control。</p></div></body>`
            );
            done({ ok: true, email });
          } catch (e) {
            done({ ok: false, error: e instanceof Error ? e.message : String(e) });
          }
        });

        const timeoutTimer = setTimeout(() => {
          done({ ok: false, error: '等待浏览器授权超时（3 分钟），请重试' });
        }, 180_000);

        srv.once('error', (err) => {
          done({ ok: false, error: `本地回调服务启动失败: ${err.message}` });
        });

        srv.listen(0, '127.0.0.1', () => {
          const addr = srv.address();
          const port = typeof addr === 'object' && addr ? addr.port : 0;
          const redirectUri = `http://127.0.0.1:${port}/callback`;
          const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
          authUrl.searchParams.set('client_id', clientId);
          authUrl.searchParams.set('redirect_uri', redirectUri);
          authUrl.searchParams.set('response_type', 'code');
          authUrl.searchParams.set('scope', 'https://www.googleapis.com/auth/drive.file openid email');
          authUrl.searchParams.set('access_type', 'offline');
          authUrl.searchParams.set('prompt', 'consent');
          authUrl.searchParams.set('state', state);
          authUrl.searchParams.set('code_challenge', codeChallenge);
          authUrl.searchParams.set('code_challenge_method', 'S256');
          void shell.openExternal(authUrl.toString()).catch((err) => {
            done({ ok: false, error: `无法打开系统浏览器: ${String(err)}` });
          });
        });
      });
    }
  );

  ipcMain.handle('wangcontrol:gdrive-upload-vault', async (_ev, content: string) => {
    try {
      const { accessToken } = await ensureGDriveAccessToken();
      const existing = await findGDriveVaultFile(accessToken);
      if (existing?.id) {
        const resp = await fetch(
          `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existing.id)}?uploadType=media&fields=id,modifiedTime`,
          {
            method: 'PATCH',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json; charset=utf-8',
            },
            body: String(content || ''),
          }
        );
        if (!resp.ok) {
          const txt = await resp.text().catch(() => '');
          return { ok: false, error: `更新 Google 云盘备份失败 (${resp.status}): ${txt.slice(0, 160)}` };
        }
        const data = (await resp.json()) as { id?: string; modifiedTime?: string };
        return { ok: true, fileId: data.id || existing.id, modifiedTime: data.modifiedTime };
      }

      const boundary = `wc_vault_${crypto.randomBytes(12).toString('hex')}`;
      const metadata = JSON.stringify({
        name: GDRIVE_FILE_NAME,
        mimeType: 'application/json',
        description: 'WANG Control End-to-End Encrypted Config Vault',
      });
      const multipartBody =
        `--${boundary}\r\n` +
        `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
        `${metadata}\r\n` +
        `--${boundary}\r\n` +
        `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
        `${String(content || '')}\r\n` +
        `--${boundary}--`;

      const resp = await fetch(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': `multipart/related; boundary=${boundary}`,
          },
          body: multipartBody,
        }
      );
      if (!resp.ok) {
        const txt = await resp.text().catch(() => '');
        return { ok: false, error: `创建 Google 云盘备份失败 (${resp.status}): ${txt.slice(0, 160)}` };
      }
      const data = (await resp.json()) as { id?: string; modifiedTime?: string };
      return { ok: true, fileId: data.id, modifiedTime: data.modifiedTime };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle('wangcontrol:gdrive-download-vault', async () => {
    try {
      const { accessToken } = await ensureGDriveAccessToken();
      const existing = await findGDriveVaultFile(accessToken);
      if (!existing?.id) {
        return { ok: true, exists: false };
      }
      const resp = await fetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(existing.id)}?alt=media`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        }
      );
      if (!resp.ok) {
        const txt = await resp.text().catch(() => '');
        return { ok: false, exists: false, error: `下载 Google 云盘备份失败 (${resp.status}): ${txt.slice(0, 160)}` };
      }
      const content = await resp.text();
      return { ok: true, exists: true, content, modifiedTime: existing.modifiedTime };
    } catch (e) {
      return { ok: false, exists: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.on('wangcontrol:ws-send-bin', (_ev, id: number, data: Uint8Array) => {
    const entry = mainSockets.get(id);
    if (entry && entry.ws.readyState === WebSocket.OPEN && data) {
      try {
        entry.ws.send(Buffer.from(data.buffer, data.byteOffset, data.byteLength), { binary: true });
      } catch {
        // ignore
      }
    }
  });

  ipcMain.on('wangcontrol:ws-close', (_ev, id: number) => {
    const entry = mainSockets.get(id);
    if (entry) {
      mainSockets.delete(id);
      try {
        entry.ws.close();
      } catch {
        // ignore
      }
    }
  });
  ipcMain.handle('wangcontrol:open-rdp', async (_ev, host: string) => {
    const cleanHost = (host || '').trim();
    if (!cleanHost) return { ok: false, error: '无效主机地址' };
    const rdpPath = path.join(os.tmpdir(), `wangcontrol-${cleanHost.replace(/[^a-zA-Z0-9.-]/g, '_')}.rdp`);
    const content = [
      `full address:s:${cleanHost}:3389`,
      'prompt for credentials:i:1',
      'administrative session:i:1',
      'screen mode id:i:1',
      'desktopwidth:i:1920',
      'desktopheight:i:1080',
      'smart sizing:i:1',
      '',
    ].join('\r\n');
    fs.writeFileSync(rdpPath, content, 'utf8');
    const errStr = await shell.openPath(rdpPath);
    if (errStr) {
      return {
        ok: false,
        error: `无法唤起系统 RDP 客户端（macOS 请先在 App Store 免费安装官方 Windows App）: ${errStr}`,
      };
    }
    return { ok: true };
  });
  ipcMain.handle('wangcontrol:clipboard-read', () => clipboard.readText());
  ipcMain.handle('wangcontrol:clipboard-write', (_ev, text: string) => {
    clipboard.writeText(text || '');
  });

  const hasLocalClipboardFilesFast = (): boolean => {
    try {
      if (process.platform === 'darwin') {
        return clipboard.has('NSFilenamesPboardType') || clipboard.has('public.file-url');
      }
      if (process.platform === 'win32') {
        return (
          clipboard.has('FileNameW') ||
          clipboard.has('Shell IDList Array') ||
          clipboard.has('Preferred DropEffect')
        );
      }
      if (process.platform === 'linux') {
        return clipboard.has('text/uri-list');
      }
    } catch {
      // ignore
    }
    return false;
  };

  const decodeXmlEntities = (s: string): string =>
    s
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');

  const encodeXmlEntities = (s: string): string =>
    s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');

  const readLocalClipboardFilePaths = async (): Promise<string[]> => {
    try {
      if (process.platform === 'darwin') {
        let paths: string[] = [];
        if (clipboard.has('NSFilenamesPboardType')) {
          const rawBuf = clipboard.readBuffer('NSFilenamesPboardType');
          if (rawBuf && rawBuf.byteLength > 0) {
            let xml = '';
            if (rawBuf.byteLength >= 6 && rawBuf.subarray(0, 6).toString('ascii') === 'bplist') {
              try {
                const converted = execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', '-', '-'], {
                  input: rawBuf,
                  timeout: 1500,
                });
                xml = converted.toString('utf8');
              } catch {
                xml = '';
              }
            } else {
              xml = rawBuf.toString('utf8');
            }
            if (xml) {
              const re = /<string>([\s\S]*?)<\/string>/g;
              let m: RegExpExecArray | null;
              while ((m = re.exec(xml)) !== null) {
                const p = decodeXmlEntities(m[1]).trim();
                if (p) paths.push(p);
              }
            }
          }
        }
        if (paths.length === 0 && clipboard.has('public.file-url')) {
          const rawUrl = (clipboard.read('public.file-url') || '').trim();
          if (rawUrl.startsWith('file://')) {
            try {
              const p = fileURLToPath(rawUrl);
              if (p) paths.push(p);
            } catch {
              // ignore invalid URL
            }
          }
        }
        return paths.filter((p) => {
          try {
            return fs.existsSync(p);
          } catch {
            return false;
          }
        });
      }

      if (process.platform === 'win32') {
        if (!hasLocalClipboardFilesFast()) return [];
        const ps = [
          'Add-Type -AssemblyName System.Windows.Forms',
          '$list = [System.Windows.Forms.Clipboard]::GetFileDropList()',
          'if ($list -and $list.Count -gt 0) {',
          '  $arr = @(); foreach ($x in $list) { $arr += [string]$x }',
          '  $j = ConvertTo-Json -InputObject $arr -Compress',
          '  [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($j)))',
          '}',
        ].join('; ');
        const { stdout } = await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-STA', '-Command', ps],
          { timeout: 3000, windowsHide: true }
        );
        const b64 = (stdout || '').trim();
        if (!b64) return [];
        const parsed = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')) as unknown;
        const arr = Array.isArray(parsed) ? parsed : typeof parsed === 'string' ? [parsed] : [];
        return arr
          .map((x) => (typeof x === 'string' ? x.trim() : ''))
          .filter((p) => {
            if (!p) return false;
            try {
              return fs.existsSync(p);
            } catch {
              return false;
            }
          });
      }

      if (process.platform === 'linux' && clipboard.has('text/uri-list')) {
        const raw = clipboard.readBuffer('text/uri-list').toString('utf8');
        const out: string[] = [];
        for (const line of raw.split(/\r?\n/)) {
          const t = line.trim();
          if (!t || t.startsWith('#') || !t.startsWith('file://')) continue;
          try {
            const p = fileURLToPath(t);
            if (p && fs.existsSync(p)) out.push(p);
          } catch {
            // ignore
          }
        }
        return out;
      }
    } catch {
      // ignore
    }
    return [];
  };

  const writeLocalClipboardFilePaths = async (rawPaths: string[]): Promise<{ ok: boolean; error?: string }> => {
    const valid = rawPaths
      .map((p) => (p || '').trim())
      .filter((p) => {
        if (!p) return false;
        try {
          return fs.existsSync(p);
        } catch {
          return false;
        }
      });
    if (valid.length === 0) {
      return { ok: false, error: '没有可写入剪贴板的本地文件' };
    }
    try {
      if (process.platform === 'darwin') {
        const script = [
          'use framework "AppKit"',
          'use framework "Foundation"',
          'on run argv',
          '  set pb to current application\'s NSPasteboard\'s generalPasteboard()',
          '  pb\'s clearContents()',
          '  set urlArr to current application\'s NSMutableArray\'s array()',
          '  repeat with p in argv',
          '    urlArr\'s addObject:(current application\'s NSURL\'s fileURLWithPath:(p as text))',
          '  end repeat',
          '  pb\'s writeObjects:urlArr',
          'end run',
        ].join('\n');
        try {
          await execFileAsync('/usr/bin/osascript', ['-e', script, ...valid], { timeout: 5000 });
          return { ok: true };
        } catch {
          // Fallback: write NSFilenamesPboardType XML plist directly via Electron clipboard
          const xml =
            '<?xml version="1.0" encoding="UTF-8"?>\n' +
            '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
            '<plist version="1.0"><array>\n' +
            valid.map((p) => `  <string>${encodeXmlEntities(p)}</string>`).join('\n') +
            '\n</array></plist>';
          clipboard.clear();
          clipboard.writeBuffer('NSFilenamesPboardType', Buffer.from(xml, 'utf8'));
          if (valid.length === 1) {
            clipboard.writeBuffer('public.file-url', Buffer.from(pathToFileURL(valid[0]).href, 'utf8'));
          }
          return { ok: true };
        }
      }

      if (process.platform === 'win32') {
        const b64 = Buffer.from(JSON.stringify(valid), 'utf8').toString('base64');
        const ps = [
          'Add-Type -AssemblyName System.Windows.Forms',
          '$json = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:WC_CLIP_FILES_B64))',
          '$parsed = ConvertFrom-Json $json',
          '$arr = if ($parsed -is [System.Array]) { $parsed } else { @($parsed) }',
          '$col = New-Object System.Collections.Specialized.StringCollection',
          'foreach ($p in $arr) { if ($p) { [void]$col.Add([string]$p) } }',
          'if ($col.Count -gt 0) {',
          '  $do = New-Object System.Windows.Forms.DataObject',
          '  $do.SetFileDropList($col)',
          '  $ms = New-Object System.IO.MemoryStream (,[byte[]](1,0,0,0))',
          '  $do.SetData("Preferred DropEffect", $ms)',
          '  [System.Windows.Forms.Clipboard]::SetDataObject($do, $true)',
          '}',
        ].join('; ');
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-STA', '-Command', ps],
          {
            timeout: 5000,
            windowsHide: true,
            env: { ...process.env, WC_CLIP_FILES_B64: b64 },
          }
        );
        return { ok: true };
      }

      if (process.platform === 'linux') {
        const uriList = valid.map((p) => pathToFileURL(p).href).join('\r\n') + '\r\n';
        clipboard.writeBuffer('text/uri-list', Buffer.from(uriList, 'utf8'));
        return { ok: true };
      }

      return { ok: false, error: '当前平台暂不支持写入文件剪贴板' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  ipcMain.handle('wangcontrol:clipboard-read-files', async () => readLocalClipboardFilePaths());
  ipcMain.handle('wangcontrol:clipboard-write-files', async (_ev, paths: string[]) =>
    writeLocalClipboardFilePaths(Array.isArray(paths) ? paths : [])
  );

  ipcMain.handle('wangcontrol:clipboard-read-payload', () => {
    // Never mistake OS file clipboard entries (Finder filename text / icon thumbnail or Explorer Shell IDList)
    // for plain text/image in background polling; file paste is handled by clipboard-read-files on Cmd+V/Ctrl+V!
    if (hasLocalClipboardFilesFast()) {
      return {};
    }
    const formats = clipboard.availableFormats();
    const text = clipboard.readText() || '';
    const img = clipboard.readImage();
    const hasImg = !img.isEmpty();
    const textTrim = text.trim();
    const looksLikeImgFile = /\.(png|jpe?g|webp|gif|bmp|tiff?)$/i.test(textTrim);
    const hasImgFmt = formats.some((f) => f.toLowerCase().startsWith('image/'));

    if (hasImg && (!textTrim || (hasImgFmt && looksLikeImgFile))) {
      let png = img.toPNG();
      // Gently cap giant 5K Retina screenshots at ~10MB PNG so transfer stays snappy
      if (png.byteLength > 10 * 1024 * 1024) {
        const sz = img.getSize();
        const targetW = Math.min(2560, Math.max(1280, Math.round(sz.width * 0.65)));
        png = img.resize({ width: targetW }).toPNG();
      }
      if (png.byteLength > 0 && png.byteLength <= 12 * 1024 * 1024) {
        return { image_base64: png.toString('base64'), image_mime: 'image/png' };
      }
    }
    if (text) {
      return { text };
    }
    if (hasImg) {
      const png = img.toPNG();
      if (png.byteLength > 0 && png.byteLength <= 12 * 1024 * 1024) {
        return { image_base64: png.toString('base64'), image_mime: 'image/png' };
      }
    }
    return {};
  });

  // Streaming local disk download & clipboard staging IPC (zero renderer memory bloat!)
  const clipCacheRoot = path.join(os.tmpdir(), 'wangcontrol-clip');
  const activeDlHandles = new Map<number, { handle: fs.promises.FileHandle; filePath: string }>();
  let nextDlHandleId = 1;
  let cachedLocalRead: { filePath: string; handle: fs.promises.FileHandle; timer: NodeJS.Timeout } | null = null;

  const closeCachedLocalRead = async () => {
    const cur = cachedLocalRead;
    cachedLocalRead = null;
    if (cur) {
      clearTimeout(cur.timer);
      try {
        await cur.handle.close();
      } catch {
        // ignore
      }
    }
  };

  ipcMain.handle('wangcontrol:clip-cache-begin', async () => {
    try {
      await fs.promises.mkdir(clipCacheRoot, { recursive: true });
      // Prune stale staging directories (>2 hours old or keeping newest 3) asynchronously
      try {
        const items = await fs.promises.readdir(clipCacheRoot, { withFileTypes: true });
        const dirs = items
          .filter((d) => d.isDirectory())
          .map((d) => {
            const full = path.join(clipCacheRoot, d.name);
            let mtime = 0;
            try {
              mtime = fs.statSync(full).mtimeMs;
            } catch {
              mtime = 0;
            }
            return { full, mtime };
          })
          .sort((a, b) => b.mtime - a.mtime);
        const now = Date.now();
        for (let i = 0; i < dirs.length; i++) {
          if (i >= 3 || now - dirs[i].mtime > 2 * 3600 * 1000) {
            void fs.promises.rm(dirs[i].full, { recursive: true, force: true }).catch(() => {});
          }
        }
      } catch {
        // ignore prune errors
      }
      const batchDir = path.join(clipCacheRoot, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
      await fs.promises.mkdir(batchDir, { recursive: true });
      return { ok: true, dirPath: batchDir };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('wangcontrol:dl-pick-dir', async (_ev, title?: string) => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const opts: Electron.OpenDialogOptions = {
      title: title || '选择保存文件夹',
      defaultPath: app.getPath('downloads'),
      properties: ['openDirectory', 'createDirectory'],
    };
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    if (res.canceled || res.filePaths.length === 0) {
      return { ok: false, canceled: true };
    }
    return { ok: true, dirPath: res.filePaths[0] };
  });

  ipcMain.handle('wangcontrol:dl-pick-save', async (_ev, defaultName: string) => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const safeName = path.basename(defaultName || 'download');
    const opts: Electron.SaveDialogOptions = {
      title: '保存远程文件',
      defaultPath: path.join(app.getPath('downloads'), safeName),
    };
    const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    if (res.canceled || !res.filePath) {
      return { ok: false, canceled: true };
    }
    return { ok: true, filePath: res.filePath };
  });

  ipcMain.handle('wangcontrol:dl-check-conflicts', async (_ev, baseDir: string, relPaths: string[]) => {
    const out: Array<{ relPath: string; existingPath: string; isDir: boolean; size: number; modTime: number }> = [];
    if (!baseDir || !Array.isArray(relPaths)) return out;
    for (const rel of relPaths) {
      const segs = rel.split('/').filter((s) => s && s !== '.' && s !== '..');
      if (segs.length === 0) continue;
      const full = path.join(baseDir, ...segs);
      try {
        const st = await fs.promises.stat(full);
        out.push({
          relPath: rel,
          existingPath: full,
          isDir: st.isDirectory(),
          size: st.size,
          modTime: Math.floor(st.mtimeMs / 1000),
        });
      } catch {
        // does not exist
      }
    }
    return out;
  });

  ipcMain.handle('wangcontrol:dl-mkdir', async (_ev, dirPath: string) => {
    try {
      await fs.promises.mkdir(dirPath, { recursive: true });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('wangcontrol:dl-open', async (_ev, filePath: string) => {
    try {
      const dir = path.dirname(filePath);
      if (dir) await fs.promises.mkdir(dir, { recursive: true });
      const handle = await fs.promises.open(filePath, 'w');
      const id = nextDlHandleId++;
      activeDlHandles.set(id, { handle, filePath });
      return { ok: true, id, path: filePath };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('wangcontrol:dl-write', async (_ev, id: number, chunk: Uint8Array) => {
    const entry = activeDlHandles.get(id);
    if (!entry) return { ok: false, error: 'download handle closed' };
    try {
      const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      await entry.handle.write(buf);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('wangcontrol:dl-close', async (_ev, id: number, abort = false) => {
    const entry = activeDlHandles.get(id);
    if (!entry) return { ok: true };
    activeDlHandles.delete(id);
    try {
      await entry.handle.close();
    } catch {
      // ignore
    }
    if (abort) {
      try {
        await fs.promises.unlink(entry.filePath);
      } catch {
        // ignore
      }
    }
    return { ok: true };
  });

  ipcMain.handle('wangcontrol:dl-reveal', (_ev, targetPath: string) => {
    if (targetPath) {
      try {
        shell.showItemInFolder(targetPath);
      } catch {
        // ignore
      }
    }
  });

  ipcMain.handle('wangcontrol:local-expand-paths', async (_ev, rawPaths: string[]) => {
    const files: Array<{
      localPath: string;
      name: string;
      size: number;
      lastModified: number;
      relativeParts: string[];
      displayPath: string;
    }> = [];
    const mkdirDirs: string[][] = [];
    const topLevelFolders: string[] = [];
    const topLevelFiles: string[] = [];
    let skippedUnreadable = 0;
    let totalBytes = 0;
    const MAX_DEPTH = 32;
    const MAX_FILES = 50000;

    const walk = async (dirPath: string, dirParts: string[], depth: number): Promise<void> => {
      if (depth > MAX_DEPTH || files.length >= MAX_FILES) {
        skippedUnreadable += 1;
        return;
      }
      if (dirParts.length === 1) {
        mkdirDirs.push(dirParts);
      }
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
      } catch {
        if (dirParts.length > 1) mkdirDirs.push(dirParts);
        skippedUnreadable += 1;
        return;
      }
      if (entries.length === 0 && dirParts.length > 1) {
        mkdirDirs.push(dirParts);
        return;
      }
      entries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      for (const ent of entries) {
        if (files.length >= MAX_FILES) break;
        const full = path.join(dirPath, ent.name);
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) {
          await walk(full, [...dirParts, ent.name], depth + 1);
        } else if (ent.isFile()) {
          try {
            const st = await fs.promises.stat(full);
            const rel = [...dirParts, ent.name];
            files.push({
              localPath: full,
              name: ent.name,
              size: st.size,
              lastModified: Math.floor(st.mtimeMs),
              relativeParts: rel,
              displayPath: rel.join('/'),
            });
            totalBytes += st.size;
          } catch {
            skippedUnreadable += 1;
          }
        }
      }
    };

    for (const raw of Array.isArray(rawPaths) ? rawPaths : []) {
      const p = (raw || '').trim();
      if (!p) continue;
      try {
        const st = await fs.promises.stat(p);
        const name = path.basename(p);
        if (st.isDirectory()) {
          topLevelFolders.push(name);
          await walk(p, [name], 0);
        } else if (st.isFile()) {
          topLevelFiles.push(name);
          files.push({
            localPath: p,
            name,
            size: st.size,
            lastModified: Math.floor(st.mtimeMs),
            relativeParts: [name],
            displayPath: name,
          });
          totalBytes += st.size;
        }
      } catch {
        skippedUnreadable += 1;
      }
    }

    return {
      files,
      mkdirDirs,
      topLevelFolders,
      topLevelFiles,
      skippedUnreadable,
      totalBytes,
    };
  });

  ipcMain.handle('wangcontrol:local-read-chunk', async (_ev, filePath: string, offset: number, length: number) => {
    if (!cachedLocalRead || cachedLocalRead.filePath !== filePath) {
      await closeCachedLocalRead();
      const handle = await fs.promises.open(filePath, 'r');
      const timer = setTimeout(() => {
        void closeCachedLocalRead();
      }, 6000);
      cachedLocalRead = { filePath, handle, timer };
    } else {
      cachedLocalRead.timer.refresh();
    }
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await cachedLocalRead.handle.read(buf, 0, length, offset);
    if (bytesRead < length) {
      await closeCachedLocalRead();
      return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
  });
  ipcMain.handle(
    'wangcontrol:clipboard-write-payload',
    (_ev, payload: { text?: string; image_base64?: string; image_mime?: string }) => {
      if (payload?.image_base64) {
        try {
          const buf = Buffer.from(payload.image_base64, 'base64');
          const img = nativeImage.createFromBuffer(buf);
          if (!img.isEmpty()) {
            clipboard.writeImage(img);
            return;
          }
        } catch {
          // ignore malformed image
        }
      }
      if (payload?.text) {
        clipboard.writeText(payload.text);
      }
    }
  );
  ipcMain.handle('wangcontrol:platform', () => process.platform);
  ipcMain.handle('wangcontrol:version', () => app.getVersion());
  ipcMain.handle('wangcontrol:toggle-fullscreen', () => {
    if (!mainWindow) return false;
    const next = !mainWindow.isFullScreen();
    mainWindow.setFullScreen(next);
    return next;
  });
  ipcMain.handle('wangcontrol:is-fullscreen', () => {
    return mainWindow ? mainWindow.isFullScreen() : false;
  });

  ipcMain.handle('wangcontrol:check-update', async (_ev, opts: { repo?: string; token?: string }) => {
    const repo = normalizeRepo(opts?.repo);
    const token = (opts?.token || '').trim();
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'User-Agent': `WangControl/${app.getVersion()}`,
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    const resp = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers });
    if (!resp.ok) {
      if (resp.status === 404) {
        throw new Error('暂未检测到可用更新包，请稍后重试');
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
    'wangcontrol:install-update',
    async (_ev, opts: { assetUrl: string; browserUrl: string; assetName: string; token?: string }) => {
      if (!opts.assetUrl) {
        await shell.openExternal(opts.browserUrl);
        return { ok: true, message: '已在浏览器打开发布页面' };
      }

      const headers: Record<string, string> = {
        'User-Agent': `WangControl/${app.getVersion()}`,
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
        const tmpDmg = path.join(os.tmpdir(), `wangcontrol-update-${Date.now()}.dmg`);
        const mntDir = path.join(os.tmpdir(), `wangcontrol-mnt-${Date.now()}`);
        fs.writeFileSync(tmpDmg, buf);
        fs.mkdirSync(mntDir, { recursive: true });
        try {
          await execFileAsync('hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mntDir, tmpDmg]);
          const srcApp = path.join(mntDir, 'WangControl.app');
          const dstApp = '/Applications/WangControl.app';
          await execFileAsync('rm', ['-rf', dstApp]);
          await execFileAsync('ditto', [srcApp, dstApp]);
          await execFileAsync('xattr', ['-cr', dstApp]).catch(() => {});
          await execFileAsync('touch', [dstApp]).catch(() => {});
          // Keep the CI unique-LC_UUID + entitlements signature intact; if user installed a persistent
          // local signing cert ("WangControl Local Sign" or legacy "TimControl Local Sign"), re-sign
          // preserving entitlements so macOS 15 keeps the Local Network grant permanently across upgrades!
          try {
            const { stdout } = await execFileAsync('security', ['find-identity', '-v', '-p', 'codesigning']);
            const localCert = stdout.includes('WangControl Local Sign')
              ? 'WangControl Local Sign'
              : stdout.includes('TimControl Local Sign')
                ? 'TimControl Local Sign'
                : '';
            if (localCert) {
              await execFileAsync('codesign', [
                '--force',
                '--deep',
                '--preserve-metadata=entitlements',
                '--sign',
                localCert,
                dstApp,
              ]);
            }
          } catch {
            // keep CI signature
          }
        } finally {
          await execFileAsync('hdiutil', ['detach', mntDir, '-force']).catch(() => {});
          fs.rmSync(tmpDmg, { force: true });
          fs.rmSync(mntDir, { recursive: true, force: true });
        }
        // Wait for current process to exit completely, then launch via `open` (WITHOUT `-n`)
        // so macOS Dock keeps the running indicator dot cleanly attached to the pinned WangControl icon!
        const pid = process.pid;
        const relauncher = spawn(
          '/bin/sh',
          [
            '-c',
            `for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do kill -0 ${pid} 2>/dev/null || break; sleep 0.2; done; open "/Applications/WangControl.app"`,
          ],
          { detached: true, stdio: 'ignore' }
        );
        relauncher.unref();
        setTimeout(() => app.quit(), 250);
        return { ok: true, message: '已安装最新版本，正在重启 WANG Control...' };
      }

      // Windows portable client: download to Downloads folder and reveal
      const dlDir = app.getPath('downloads');
      const outPath = path.join(dlDir, opts.assetName || 'WangControl-latest.exe');
      fs.writeFileSync(outPath, buf);
      shell.showItemInFolder(outPath);
      return { ok: true, message: `新版客户端已下载到: ${outPath}` };
    }
  );

  const KIWIVM_ALLOWED_ENDPOINTS = new Set([
    'getLiveServiceInfo',
    'getServiceInfo',
    'start',
    'stop',
    'restart',
    'kill',
    'snapshot/list',
    'snapshot/create',
    'snapshot/restore',
    'snapshot/delete',
    'snapshot/toggleSticky',
    'migrate/getLocations',
    'migrate/start',
  ]);

  ipcMain.handle(
    'wangcontrol:kiwivm-call',
    async (
      _event,
      opts: {
        veid: string;
        apiKey: string;
        endpoint: string;
        params?: Record<string, string>;
      }
    ): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> => {
      const veid = (opts?.veid || '').trim();
      const apiKey = (opts?.apiKey || '').trim();
      const endpoint = (opts?.endpoint || '').trim();
      if (!veid || !apiKey) {
        return { ok: false, error: '请填写完整的 VEID 和 API Key' };
      }
      if (!KIWIVM_ALLOWED_ENDPOINTS.has(endpoint)) {
        return { ok: false, error: `不支持的 KiwiVM 接口: ${endpoint}` };
      }

      const body = new URLSearchParams();
      body.set('veid', veid);
      body.set('api_key', apiKey);
      if (opts.params) {
        for (const [k, v] of Object.entries(opts.params)) {
          if (v !== undefined && v !== null) {
            body.set(k, String(v));
          }
        }
      }

      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 22_000);
      try {
        const resp = await fetch(`https://api.64clouds.com/v1/${endpoint}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': `WANG-Control/${app.getVersion()}`,
          },
          body: body.toString(),
          signal: ctrl.signal,
        });
        const text = await resp.text();
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return {
            ok: false,
            error: resp.ok ? 'KiwiVM 返回了无效的 JSON 响应' : `KiwiVM 接口请求失败 (HTTP ${resp.status})`,
          };
        }
        const errCode = Number(parsed.error ?? 0);
        if (!resp.ok || errCode !== 0) {
          const rawMsg = typeof parsed.message === 'string' ? parsed.message.trim() : '';
          let friendly = rawMsg || `KiwiVM 返回错误码 ${errCode || resp.status}`;
          if (/authentication|invalid.*key|700005|700001/i.test(`${errCode} ${rawMsg}`)) {
            friendly = `认证失败（VEID 或 API Key 不正确）：${rawMsg || `code ${errCode}`}`;
          }
          return { ok: false, data: parsed, error: friendly };
        }
        return { ok: true, data: parsed };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/abort/i.test(msg)) {
          return { ok: false, error: '请求搬瓦工 KiwiVM API 超时（22s），请稍后重试' };
        }
        return { ok: false, error: `连接搬瓦工 KiwiVM API 失败：${msg}` };
      } finally {
        clearTimeout(timer);
      }
    }
  );

  createWindow();

  // Lightweight in-memory OS interface watcher (0 packets, <0.2ms):
  // Immediately notifies renderer when macOS/Windows switches Wi-Fi SSID / Hotspot / Ethernet
  // (where Chromium's window 'online' event often does NOT fire because en0 stays online!).
  let lastNetSig = computePhysicalNetworkSignature();
  let netNotifyTimer: ReturnType<typeof setTimeout> | null = null;
  const netWatchInterval = setInterval(() => {
    const curSig = computePhysicalNetworkSignature();
    if (curSig === lastNetSig) return;
    lastNetSig = curSig;
    if (netNotifyTimer) clearTimeout(netNotifyTimer);
    netNotifyTimer = setTimeout(() => {
      netNotifyTimer = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('wangcontrol:network-changed', { signature: lastNetSig });
      }
    }, 350);
  }, 2000);
  netWatchInterval.unref?.();
  app.on('before-quit', () => {
    clearInterval(netWatchInterval);
    if (netNotifyTimer) clearTimeout(netNotifyTimer);
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

// Allow self-signed TLS certificates STRICTLY for local 127.0.0.1 E2EE tunnel ports
// (so Unraid HTTPS / iKuai / OpenWrt / optical modem HTTPS pages load cleanly inside embedded webview).
app.on('certificate-error', (event, _webContents, url, _error, _cert, callback) => {
  if (/^https:\/\/127\.0\.0\.1:\d+(\/|$)/i.test(url)) {
    event.preventDefault();
    callback(true);
    return;
  }
  callback(false);
});

const isAllowedLoopbackPopupURL = (url: string): boolean =>
  !url || url === 'about:blank' || /^https?:\/\/127\.0\.0\.1:\d+(\/|$)/i.test(url);

function attachWebUIPopupHandlers(contents: Electron.WebContents): void {
  void contents.session.setProxy({ mode: 'direct' }).catch(() => {});
  contents.setWindowOpenHandler(({ url }) => {
    if (isAllowedLoopbackPopupURL(url)) {
      // Allow Unraid VM Console (noVNC), Web Terminal (>_), and VM/Docker log popups
      // in dedicated sandboxed BrowserWindows sharing the same proxy-free loopback session.
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1180,
          height: 780,
          minWidth: 640,
          minHeight: 420,
          backgroundColor: '#0b1220',
          autoHideMenuBar: true,
          webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            session: contents.session,
          },
        },
      };
    }
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  contents.on('did-create-window', (childWin) => {
    webuiPopups.add(childWin);
    childWin.on('closed', () => {
      webuiPopups.delete(childWin);
    });
    const childWC = childWin.webContents;
    childWC.on('will-navigate', (navEv, navUrl) => {
      if (isAllowedLoopbackPopupURL(navUrl)) return;
      navEv.preventDefault();
      if (/^https?:\/\//i.test(navUrl)) {
        void shell.openExternal(navUrl);
      }
    });
    attachWebUIPopupHandlers(childWC);
  });
}

app.on('web-contents-created', (_ev, contents) => {
  if (contents.getType() !== 'webview') return;
  attachWebUIPopupHandlers(contents);
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
