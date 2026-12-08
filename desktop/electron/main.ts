import { app, BrowserWindow, clipboard, ipcMain, Menu, nativeImage, session, shell } from 'electron';
import { execFile, spawn } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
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
  ipcMain.handle('wangcontrol:clipboard-read-payload', () => {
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

app.on('web-contents-created', (_ev, contents) => {
  if (contents.getType() !== 'webview') return;
  void contents.session.setProxy({ mode: 'direct' }).catch(() => {});
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\/127\.0\.0\.1:\d+(\/|$)/i.test(url)) {
      void contents.loadURL(url);
    } else if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
