// electron-builder afterPack hook:
// Patches the Mach-O LC_UUID of Electron's main executable (and helpers) to a unique,
// deterministic UUID derived from com.wangcontrol.desktop so macOS 15 Sequoia never suffers
// from the Electron LC_UUID collision bug that silently hides apps from Privacy -> Local Network
// and drops LAN TCP connections with EHOSTUNREACH!
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const BUNDLE_ID = 'com.wangcontrol.desktop';
const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGIC = 0xcafebabe;
const FAT_CIGAM = 0xbebafeca;
const LC_UUID = 0x1b; // Mach-O LC_UUID = 0x1b (27)

function makeDeterministicUUID(seed) {
  const hash = crypto.createHash('sha256').update(seed).digest().subarray(0, 16);
  // Set RFC 4122 version 4 & variant bits
  hash[6] = (hash[6] & 0x0f) | 0x40;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  return hash;
}

function patchMachOSlice(buf, sliceOffset, uuidBytes) {
  if (sliceOffset + 32 > buf.length) return false;
  const magic = buf.readUInt32LE(sliceOffset);
  if (magic !== MH_MAGIC_64) return false;

  const ncmds = buf.readUInt32LE(sliceOffset + 16);
  let off = sliceOffset + 32; // sizeof(mach_header_64) == 32
  for (let i = 0; i < ncmds; i++) {
    if (off + 8 > buf.length) break;
    const cmd = buf.readUInt32LE(off);
    const cmdsize = buf.readUInt32LE(off + 4);
    if (cmdsize < 8 || off + cmdsize > buf.length) break;
    if (cmd === LC_UUID && cmdsize === 24) {
      uuidBytes.copy(buf, off + 8, 0, 16);
      return true;
    }
    off += cmdsize;
  }
  return false;
}

function patchBinaryUUID(binPath, label) {
  if (!fs.existsSync(binPath)) return false;
  const buf = fs.readFileSync(binPath);
  if (buf.length < 32) return false;

  const uuidBytes = makeDeterministicUUID(`${BUNDLE_ID}:${label}`);
  let patched = false;

  const magicBE = buf.readUInt32BE(0);
  if (magicBE === FAT_MAGIC || magicBE === FAT_CIGAM) {
    const nfat = buf.readUInt32BE(4);
    for (let i = 0; i < nfat; i++) {
      const archOff = buf.readUInt32BE(8 + i * 20 + 8);
      if (patchMachOSlice(buf, archOff, uuidBytes)) {
        patched = true;
      }
    }
  } else {
    patched = patchMachOSlice(buf, 0, uuidBytes);
  }

  if (patched) {
    fs.writeFileSync(binPath, buf);
    const hex = uuidBytes.toString('hex');
    const formatted = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    console.log(`[afterPack] Patched LC_UUID -> ${formatted} on ${path.basename(binPath)}`);
  } else {
    console.warn(`[afterPack] LC_UUID not found in ${binPath}`);
  }
  return patched;
}

async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') {
    return;
  }
  const appName = context.packager.appInfo.productFilename;
  const appPath = path.join(context.appOutDir, `${appName}.app`);
  const macosDir = path.join(appPath, 'Contents', 'MacOS');
  const mainBin = path.join(macosDir, appName);

  patchBinaryUUID(mainBin, `main:${context.arch}`);

  // Also patch Electron Helper executables so helper processes never collide either
  const fwDir = path.join(appPath, 'Contents', 'Frameworks');
  if (fs.existsSync(fwDir)) {
    for (const entry of fs.readdirSync(fwDir)) {
      if (entry.endsWith('.app')) {
        const helperBase = entry.slice(0, -4);
        const helperBin = path.join(fwDir, entry, 'Contents', 'MacOS', helperBase);
        patchBinaryUUID(helperBin, `helper:${helperBase}:${context.arch}`);
      }
    }
  }

  // Re-sign bundle recursively with proper network entitlements after patching LC_UUID
  const entitlements = path.join(__dirname, '..', 'build', 'entitlements.mac.plist');
  try {
    const args = ['--force', '--deep', '--sign', '-'];
    if (fs.existsSync(entitlements)) {
      args.push('--entitlements', entitlements);
    }
    args.push(appPath);
    execFileSync('codesign', args, { stdio: 'inherit' });
    console.log(`[afterPack] Re-signed ${appPath} cleanly with network entitlements.`);
  } catch (err) {
    console.warn(`[afterPack] codesign warning:`, err.message);
  }
}

afterPack.default = afterPack;
afterPack.patchMachOSlice = patchMachOSlice;
afterPack.makeDeterministicUUID = makeDeterministicUUID;
module.exports = afterPack;
