import React, { useEffect, useRef } from 'react';

export interface GlobeClusterPin {
  code: string;
  label: string;
  lat: number;
  lon: number;
  count: number;
  onlineCount: number;
}

interface DotGlobeProps {
  pins: GlobeClusterPin[];
  theme: 'dark' | 'light';
  activeRegion?: string | null;
  focusTarget?: { lat: number; lon: number; seq: number } | null;
  size?: number;
  onSelectRegion?: (code: string) => void;
}

// Simplified accurate world land polygons [lon, lat] for crisp dot-matrix Earth silhouette
const WORLD_POLYGONS: Array<Array<[number, number]>> = [
  // North America
  [
    [-166, 65], [-156, 71], [-138, 69], [-124, 70], [-108, 68], [-94, 63], [-82, 62],
    [-77, 54], [-65, 60], [-55, 52], [-66, 44], [-71, 41], [-76, 35], [-81, 25],
    [-83, 30], [-90, 29], [-97, 26], [-96, 19], [-88, 16], [-83, 9], [-78, 8],
    [-85, 11], [-93, 15], [-105, 20], [-110, 24], [-117, 32], [-124, 40], [-125, 49],
    [-136, 58], [-152, 60], [-162, 56], [-166, 61],
  ],
  // Greenland
  [[-52, 60], [-42, 60], [-22, 70], [-18, 81], [-44, 83], [-68, 76], [-56, 67]],
  // South America
  [
    [-78, 9], [-68, 11], [-60, 8], [-50, 1], [-35, -6], [-39, -15], [-42, -23],
    [-53, -34], [-65, -42], [-68, -54], [-74, -52], [-73, -38], [-71, -18], [-81, -5], [-79, 2],
  ],
  // Europe (Western + Central + Southern)
  [
    [-9, 37], [-9, 43], [-2, 43], [-5, 48], [2, 51], [8, 54], [10, 58], [14, 54],
    [22, 55], [28, 60], [38, 66], [42, 46], [29, 41], [24, 37], [18, 40], [12, 42],
    [9, 44], [4, 43], [-1, 37], [-6, 36],
  ],
  // Scandinavia
  [[5, 59], [10, 64], [18, 69], [30, 70], [32, 64], [24, 60], [18, 56], [12, 56]],
  // UK & Ireland
  [[-6, 50], [2, 51], [1, 55], [-3, 58], [-7, 57], [-10, 52]],
  // Africa
  [
    [-17, 15], [-13, 28], [-6, 35], [10, 37], [25, 32], [33, 31], [43, 12], [51, 11],
    [41, -2], [40, -15], [33, -26], [26, -34], [18, -34], [14, -22], [12, -6], [9, 4],
    [2, 6], [-8, 5], [-16, 11],
  ],
  // Madagascar
  [[44, -25], [47, -25], [50, -13], [48, -12], [44, -18]],
  // Arabian Peninsula & Middle East
  [[35, 31], [42, 37], [50, 30], [59, 22], [53, 16], [44, 13], [39, 21], [35, 28]],
  // Eurasia / Asia mainland
  [
    [38, 66], [60, 70], [85, 73], [115, 73], [142, 71], [172, 66], [164, 59], [156, 51],
    [141, 53], [135, 44], [129, 36], [126, 38], [122, 40], [118, 38], [122, 31],
    [120, 23], [114, 22], [108, 21], [109, 12], [104, 10], [100, 14], [103, 2],
    [98, 8], [94, 16], [88, 22], [80, 13], [77, 8], [72, 21], [66, 25], [56, 26],
    [48, 30], [42, 37], [40, 44], [38, 55],
  ],
  // Japan
  [[130, 31], [136, 34], [141, 36], [145, 43], [141, 45], [139, 39], [135, 36], [130, 33]],
  // Taiwan
  [[120.1, 22.0], [121.9, 22.3], [122.0, 25.3], [120.8, 25.3]],
  // Philippines
  [[120, 14], [123, 18], [126, 12], [125, 6], [121, 7]],
  // Sumatra & Java & Borneo
  [[95, 5], [104, -1], [106, -6], [114, -8], [114, -6], [104, -4], [97, 2]],
  [[109, 1], [115, 6], [119, 4], [117, -3], [111, -3]],
  // Australia
  [
    [114, -22], [122, -17], [131, -12], [136, -12], [142, -11], [146, -18], [153, -27],
    [150, -37], [140, -38], [131, -32], [122, -34], [115, -34], [113, -26],
  ],
  // New Zealand
  [[167, -46], [174, -41], [178, -37], [174, -35], [172, -41], [166, -45]],
];

function pointInPoly(lon: number, lat: number, poly: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0];
    const yi = poly[i][1];
    const xj = poly[j][0];
    const yj = poly[j][1];
    const intersect = yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function isLand(lat: number, lon: number): boolean {
  for (let i = 0; i < WORLD_POLYGONS.length; i++) {
    if (pointInPoly(lon, lat, WORLD_POLYGONS[i])) return true;
  }
  return false;
}

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

function latLonToVec3(latDeg: number, lonDeg: number): Vec3 {
  const lat = (latDeg * Math.PI) / 180;
  const lon = (lonDeg * Math.PI) / 180;
  const cosLat = Math.cos(lat);
  return {
    x: cosLat * Math.sin(lon),
    y: Math.sin(lat),
    z: cosLat * Math.cos(lon),
  };
}

// Precompute uniform Fibonacci sphere lattice filtered to real continents (~1,150 land dots)
const LAND_DOTS: Vec3[] = (() => {
  const pts: Vec3[] = [];
  const totalSamples = 3600;
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < totalSamples; i++) {
    const y = 1 - (i / (totalSamples - 1)) * 2;
    const latDeg = (Math.asin(Math.max(-1, Math.min(1, y))) * 180) / Math.PI;
    if (latDeg < -58 || latDeg > 82) continue;
    const theta = goldenAngle * i;
    let lonDeg = ((theta * 180) / Math.PI) % 360;
    if (lonDeg > 180) lonDeg -= 360;
    if (lonDeg < -180) lonDeg += 360;
    if (isLand(latDeg, lonDeg)) {
      pts.push(latLonToVec3(latDeg, lonDeg));
    }
  }
  return pts;
})();

function rotatePoint(p: Vec3, yaw: number, pitch: number): Vec3 {
  // Rotate around Y by yaw, then around X by pitch
  const cosY = Math.cos(yaw);
  const sinY = Math.sin(yaw);
  const x1 = p.x * cosY - p.z * sinY;
  const z1 = p.x * sinY + p.z * cosY;
  const y1 = p.y;

  const cosP = Math.cos(pitch);
  const sinP = Math.sin(pitch);
  const y2 = y1 * cosP - z1 * sinP;
  const z2 = y1 * sinP + z1 * cosP;
  return { x: x1, y: y2, z: z2 };
}

export const DotGlobe: React.FC<DotGlobeProps> = ({
  pins,
  theme,
  activeRegion,
  focusTarget,
  size = 216,
  onSelectRegion,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pinsRef = useRef(pins);
  pinsRef.current = pins;
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const activeRegionRef = useRef(activeRegion);
  activeRegionRef.current = activeRegion;
  const projectedPinsRef = useRef<Array<{ code: string; sx: number; sy: number; r: number }>>([]);

  // Default camera faces East/Southeast Asia (Taiwan/Singapore/Japan/China front & center!)
  // Because x1 = sin(lon - yaw), facing longitude L requires yaw = +L.
  const rotRef = useRef({
    yaw: (112 * Math.PI) / 180,
    pitch: (22 * Math.PI) / 180,
    targetYaw: null as number | null,
    targetPitch: null as number | null,
    dragging: false,
    lastX: 0,
    lastY: 0,
    movedDist: 0,
    pauseUntil: 0,
  });

  useEffect(() => {
    if (!focusTarget) return;
    const tYaw = (focusTarget.lon * Math.PI) / 180;
    const tPitch = Math.max(-0.85, Math.min(0.85, (focusTarget.lat * Math.PI) / 180));
    rotRef.current.targetYaw = tYaw;
    rotRef.current.targetPitch = tPitch;
    rotRef.current.pauseUntil = performance.now() + 5500;
  }, [focusTarget]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = size * dpr;
    canvas.height = size * dpr;

    let rafId = 0;
    let lastTs = performance.now();

    const draw = (now: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTs) / 1000));
      lastTs = now;

      const rot = rotRef.current;
      if (!rot.dragging) {
        if (rot.targetYaw !== null && rot.targetPitch !== null) {
          // Shortest angular delta for yaw
          let diffY = ((rot.targetYaw - rot.yaw + Math.PI) % (Math.PI * 2)) - Math.PI;
          if (diffY < -Math.PI) diffY += Math.PI * 2;
          const diffP = rot.targetPitch - rot.pitch;
          rot.yaw += diffY * Math.min(1, dt * 6.5);
          rot.pitch += diffP * Math.min(1, dt * 6.5);
          if (Math.abs(diffY) < 0.008 && Math.abs(diffP) < 0.008) {
            rot.targetYaw = null;
            rot.targetPitch = null;
          }
        } else if (now > rot.pauseUntil) {
          rot.yaw -= dt * 0.11;
        }
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, size, size);

      const cx = size / 2;
      const cy = size / 2;
      const R = size * 0.445;
      const isDark = themeRef.current === 'dark';

      // 1. Soft atmospheric sphere drop shadow
      const glow = ctx.createRadialGradient(cx, cy + 4, R * 0.72, cx, cy + 4, R * 1.12);
      if (isDark) {
        glow.addColorStop(0, 'rgba(56, 189, 248, 0.12)');
        glow.addColorStop(1, 'rgba(15, 23, 42, 0)');
      } else {
        glow.addColorStop(0, 'rgba(120, 113, 108, 0.16)');
        glow.addColorStop(1, 'rgba(247, 244, 238, 0)');
      }
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(cx, cy + 4, R * 1.12, 0, Math.PI * 2);
      ctx.fill();

      // 2. Main 3D sphere shading (matte ivory in light mode, deep sapphire glass in dark mode)
      const sphereGrad = ctx.createRadialGradient(
        cx - R * 0.28,
        cy - R * 0.28,
        R * 0.08,
        cx,
        cy,
        R
      );
      if (isDark) {
        sphereGrad.addColorStop(0, '#1e2c48');
        sphereGrad.addColorStop(0.62, '#111b2e');
        sphereGrad.addColorStop(1, '#080e1a');
      } else {
        sphereGrad.addColorStop(0, '#ffffff');
        sphereGrad.addColorStop(0.64, '#f2eee7');
        sphereGrad.addColorStop(1, '#dfd9ce');
      }
      ctx.fillStyle = sphereGrad;
      ctx.beginPath();
      ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.fill();

      // Subtle rim border
      ctx.strokeStyle = isDark ? 'rgba(96, 165, 250, 0.24)' : 'rgba(120, 113, 108, 0.2)';
      ctx.lineWidth = 1;
      ctx.stroke();

      // 3. Draw continent dot-matrix lattice
      const yaw = rot.yaw;
      const pitch = rot.pitch;
      for (let i = 0; i < LAND_DOTS.length; i++) {
        const rp = rotatePoint(LAND_DOTS[i], yaw, pitch);
        if (rp.z < -0.14) continue; // cull deep back hemisphere
        const sx = cx + rp.x * R * 0.96;
        const sy = cy - rp.y * R * 0.96;
        const depth = Math.max(0, Math.min(1, (rp.z + 0.14) / 1.14));
        const dotR = 0.72 + depth * 0.65;
        if (isDark) {
          ctx.fillStyle = `rgba(148, 197, 255, ${(0.08 + depth * 0.56).toFixed(3)})`;
        } else {
          ctx.fillStyle = `rgba(68, 64, 60, ${(0.07 + depth * 0.52).toFixed(3)})`;
        }
        ctx.beginPath();
        ctx.arc(sx, sy, dotR, 0, Math.PI * 2);
        ctx.fill();
      }

      // 4. Draw live host cluster pins
      const pulse = (Math.sin(now / 520) + 1) * 0.5;
      const hitList: Array<{ code: string; sx: number; sy: number; r: number }> = [];

      const sortedPins = [...pinsRef.current]
        .map((pin) => ({
          pin,
          rp: rotatePoint(latLonToVec3(pin.lat, pin.lon), yaw, pitch),
        }))
        .sort((a, b) => a.rp.z - b.rp.z);

      for (const { pin, rp } of sortedPins) {
        const sx = cx + rp.x * R * 0.96;
        const sy = cy - rp.y * R * 0.96;
        const isFront = rp.z >= -0.05;
        const isSelected = activeRegionRef.current === pin.code;
        const allOffline = pin.onlineCount === 0;

        if (!isFront) {
          ctx.fillStyle = isDark ? 'rgba(251, 146, 60, 0.22)' : 'rgba(180, 83, 9, 0.18)';
          ctx.beginPath();
          ctx.arc(sx, sy, 2.2, 0, Math.PI * 2);
          ctx.fill();
          continue;
        }

        const pinColor = allOffline
          ? '#94a3b8'
          : pin.code === 'LAN'
          ? isDark
            ? '#34d399'
            : '#0d9488'
          : isSelected
          ? isDark
            ? '#38bdf8'
            : '#c2410c'
          : isDark
          ? '#fb923c'
          : '#c2410c';

        // Outer pulse halo
        const haloR = (isSelected ? 7.5 : 5.5) + pulse * 3.5;
        ctx.fillStyle = allOffline
          ? 'rgba(148, 163, 184, 0.16)'
          : pin.code === 'LAN'
          ? 'rgba(52, 211, 153, 0.22)'
          : isDark
          ? 'rgba(251, 146, 60, 0.24)'
          : 'rgba(194, 65, 12, 0.2)';
        ctx.beginPath();
        ctx.arc(sx, sy, haloR, 0, Math.PI * 2);
        ctx.fill();

        // Core dot
        ctx.fillStyle = pinColor;
        ctx.beginPath();
        ctx.arc(sx, sy, isSelected ? 4.2 : 3.3, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = isDark ? '#0f172a' : '#ffffff';
        ctx.lineWidth = 1.2;
        ctx.stroke();

        // Cluster count label beside dot (matches Figure 2 aesthetic!)
        if (pin.count > 0) {
          ctx.font = '700 10px ui-monospace, SFMono-Regular, Menlo, sans-serif';
          ctx.fillStyle = isDark ? '#f8fafc' : '#292524';
          ctx.textBaseline = 'middle';
          ctx.fillText(String(pin.count), sx + 6.5, sy + 0.5);
        }

        hitList.push({ code: pin.code, sx, sy, r: 12 });
      }
      projectedPinsRef.current = hitList;

      ctx.restore();
      rafId = window.requestAnimationFrame(draw);
    };

    rafId = window.requestAnimationFrame(draw);
    return () => window.cancelAnimationFrame(rafId);
  }, [size]);

  return (
    <canvas
      ref={canvasRef}
      className="fleet-globe-canvas"
      style={{ width: size, height: size }}
      title="拖动可旋转 3D 地球，点击节点光点筛选该地区主机"
      onMouseDown={(e) => {
        rotRef.current.dragging = true;
        rotRef.current.lastX = e.clientX;
        rotRef.current.lastY = e.clientY;
        rotRef.current.movedDist = 0;
        rotRef.current.targetYaw = null;
        rotRef.current.targetPitch = null;
      }}
      onMouseMove={(e) => {
        if (!rotRef.current.dragging) return;
        const dx = e.clientX - rotRef.current.lastX;
        const dy = e.clientY - rotRef.current.lastY;
        rotRef.current.lastX = e.clientX;
        rotRef.current.lastY = e.clientY;
        rotRef.current.movedDist += Math.hypot(dx, dy);
        rotRef.current.yaw -= dx * 0.0085;
        rotRef.current.pitch = Math.max(-1.05, Math.min(1.05, rotRef.current.pitch + dy * 0.0085));
      }}
      onMouseUp={(e) => {
        const wasClick = rotRef.current.movedDist < 5;
        rotRef.current.dragging = false;
        rotRef.current.pauseUntil = performance.now() + 2600;
        if (wasClick && onSelectRegion && canvasRef.current) {
          const rect = canvasRef.current.getBoundingClientRect();
          const mx = e.clientX - rect.left;
          const my = e.clientY - rect.top;
          for (const hit of projectedPinsRef.current) {
            if (Math.hypot(mx - hit.sx, my - hit.sy) <= hit.r) {
              onSelectRegion(hit.code);
              break;
            }
          }
        }
      }}
      onMouseLeave={() => {
        if (rotRef.current.dragging) {
          rotRef.current.dragging = false;
          rotRef.current.pauseUntil = performance.now() + 2200;
        }
      }}
    />
  );
};
