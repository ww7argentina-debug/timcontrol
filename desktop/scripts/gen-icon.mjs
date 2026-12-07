// Generates a crisp 1024x1024 PNG macOS/Windows app icon for WANG Control (pure Node.js, zero deps).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const W = 512;
const H = 512;
const raw = Buffer.alloc((W * 4 + 1) * H);

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const body = Buffer.concat([t, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function insideRoundedRect(x, y, rx, ry, rw, rh, rad) {
  if (x < rx || x >= rx + rw || y < ry || y >= ry + rh) return false;
  const cx = Math.max(rx + rad, Math.min(x, rx + rw - rad));
  const cy = Math.max(ry + rad, Math.min(y, ry + rh - rad));
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= rad * rad;
}

for (let y = 0; y < H; y++) {
  const rowOff = y * (W * 4 + 1);
  raw[rowOff] = 0; // filter type None
  for (let x = 0; x < W; x++) {
    const px = rowOff + 1 + x * 4;
    if (!insideRoundedRect(x, y, 28, 28, W - 56, H - 56, 108)) {
      raw[px] = 0; raw[px + 1] = 0; raw[px + 2] = 0; raw[px + 3] = 0;
      continue;
    }
    const t = (x + y) / (W + H);
    let r = Math.round(37 + t * (124 - 37));
    let g = Math.round(99 + t * (58 - 99));
    let b = Math.round(235 + t * (237 - 235));

    // Monitor outer frame
    const inMonitorOuter = insideRoundedRect(x, y, 118, 128, 276, 198, 24);
    const inMonitorInner = insideRoundedRect(x, y, 144, 154, 224, 146, 10);
    // Stand
    const inStandNeck = x >= 232 && x <= 280 && y >= 326 && y <= 368;
    const inStandBase = insideRoundedRect(x, y, 184, 362, 144, 24, 12);
    // Inner "T" glyph
    const inTBar = insideRoundedRect(x, y, 196, 186, 120, 26, 8);
    const inTStem = insideRoundedRect(x, y, 243, 196, 26, 78, 8);

    if ((inMonitorOuter && !inMonitorInner) || inStandNeck || inStandBase || inTBar || inTStem) {
      r = 248; g = 250; b = 252;
    } else if (inMonitorInner) {
      r = 15; g = 23; b = 42;
    }

    raw[px] = r;
    raw[px + 1] = g;
    raw[px + 2] = b;
    raw[px + 3] = 255;
  }
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;

const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk('IHDR', ihdr),
  chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
  chunk('IEND', Buffer.alloc(0)),
]);

const outPath = path.resolve('build/icon.png');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, png);
console.log('Generated icon:', outPath, png.length, 'bytes');
