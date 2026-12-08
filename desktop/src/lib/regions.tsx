import React from 'react';
import { DeviceInfo } from './protocol';

export interface RegionMeta {
  code: string;
  name: string;
  enName: string;
  lat: number;
  lon: number;
}

export const REGION_CATALOG: RegionMeta[] = [
  { code: 'LAN', name: '家庭局域网', enName: 'Home LAN', lat: 31.23, lon: 121.47 },
  { code: 'UNRAID', name: 'Unraid NAS', enName: 'Unraid', lat: 31.23, lon: 121.47 },
  { code: 'TW', name: '中国台湾', enName: 'Taiwan, China', lat: 25.03, lon: 121.56 },
  { code: 'SG', name: '新加坡', enName: 'Singapore', lat: 1.35, lon: 103.82 },
  { code: 'US', name: '美国', enName: 'United States', lat: 37.39, lon: -122.08 },
  { code: 'HK', name: '中国香港', enName: 'Hong Kong', lat: 22.32, lon: 114.17 },
  { code: 'JP', name: '日本', enName: 'Japan', lat: 35.68, lon: 139.69 },
  { code: 'KR', name: '韩国', enName: 'South Korea', lat: 37.57, lon: 126.98 },
  { code: 'CN', name: '中国大陆', enName: 'China', lat: 31.23, lon: 121.47 },
  { code: 'DE', name: '德国', enName: 'Germany', lat: 50.11, lon: 8.68 },
  { code: 'GB', name: '英国', enName: 'United Kingdom', lat: 51.51, lon: -0.13 },
  { code: 'NL', name: '荷兰', enName: 'Netherlands', lat: 52.37, lon: 4.9 },
  { code: 'FR', name: '法国', enName: 'France', lat: 48.86, lon: 2.35 },
  { code: 'AU', name: '澳大利亚', enName: 'Australia', lat: -33.87, lon: 151.21 },
  { code: 'CA', name: '加拿大', enName: 'Canada', lat: 43.65, lon: -79.38 },
  { code: 'RU', name: '俄罗斯', enName: 'Russia', lat: 55.76, lon: 37.62 },
  { code: 'MY', name: '马来西亚', enName: 'Malaysia', lat: 3.14, lon: 101.69 },
  { code: 'TH', name: '泰国', enName: 'Thailand', lat: 13.76, lon: 100.5 },
  { code: 'VN', name: '越南', enName: 'Vietnam', lat: 21.03, lon: 105.85 },
  { code: 'IN', name: '印度', enName: 'India', lat: 19.08, lon: 72.88 },
  { code: 'TR', name: '土耳其', enName: 'Turkey', lat: 41.01, lon: 28.98 },
  { code: 'CH', name: '瑞士', enName: 'Switzerland', lat: 47.37, lon: 8.54 },
  { code: 'SE', name: '瑞典', enName: 'Sweden', lat: 59.33, lon: 18.07 },
  { code: 'FI', name: '芬兰', enName: 'Finland', lat: 60.17, lon: 24.94 },
  { code: 'BR', name: '巴西', enName: 'Brazil', lat: -23.55, lon: -46.63 },
];

const REGION_MAP = new Map<string, RegionMeta>(REGION_CATALOG.map((r) => [r.code, r]));

export function getRegionMeta(code?: string): RegionMeta {
  const key = (code || '').trim().toUpperCase();
  return (
    REGION_MAP.get(key) || {
      code: key || 'UN',
      name: key || '未知地区',
      enName: key || 'Unknown',
      lat: 22.0,
      lon: 114.0,
    }
  );
}

export function isUnraidDevice(dev: DeviceInfo): boolean {
  if (dev.is_relay_host) return false;
  const g = (dev.group || '').trim().toLowerCase();
  if (g === 'unraid' || g === 'unraid 主机' || g === 'unraid nas' || g === 'unraid server') return true;
  const osPretty = (dev.telemetry?.os_pretty || '').trim().toLowerCase();
  if (osPretty.startsWith('unraid')) return true;
  return false;
}

export function isHomeLanDevice(dev: DeviceInfo): boolean {
  if (dev.is_relay_host || isUnraidDevice(dev)) return false;
  const g = (dev.group || '').trim().toLowerCase();
  if (g === 'home lan' || g === '家庭局域网' || g === 'lan') return true;
  if (dev.source === 'lan' || dev.source === 'manual') return true;
  return Boolean(dev.lan_ips && dev.lan_ips.length > 0 && dev.os === 'windows');
}

export function inferDeviceRegion(
  dev: DeviceInfo,
  overrideCode?: string
): { code: string; lat: number; lon: number; label: string } {
  const manual = (overrideCode || '').trim().toUpperCase();
  if (manual && manual !== 'AUTO') {
    const m = getRegionMeta(manual);
    return { code: m.code, lat: m.lat, lon: m.lon, label: m.name };
  }

  if (isUnraidDevice(dev)) {
    const m = getRegionMeta('UNRAID');
    return { code: 'UNRAID', lat: m.lat, lon: m.lon, label: m.name };
  }

  if (isHomeLanDevice(dev)) {
    const m = getRegionMeta('LAN');
    return { code: 'LAN', lat: m.lat, lon: m.lon, label: m.name };
  }

  const geoCC = (dev.telemetry?.geo_cc || '').trim().toUpperCase();
  if (geoCC && geoCC.length === 2) {
    const m = getRegionMeta(geoCC);
    const lat = dev.telemetry?.geo_lat || m.lat;
    const lon = dev.telemetry?.geo_lon || m.lon;
    return {
      code: geoCC,
      lat,
      lon,
      label: REGION_MAP.has(geoCC) ? m.name : dev.telemetry?.geo_country || geoCC,
    };
  }

  // Friendly fallback heuristic from hostname / relay URL before GeoIP arrives
  const hint = `${dev.name || ''} ${dev.self_relay_url || ''}`.toLowerCase();
  let guessed = 'SG';
  if (/(taiwan|\btw\b|tw\.|chg-|hinet|taipei)/.test(hint)) guessed = 'TW';
  else if (/(\bsg\b|sg\d|singapore)/.test(hint)) guessed = 'SG';
  else if (/(\bus\b|tim|onami|la\d|ny\d|silicon|oregon|dallas|san jose)/.test(hint)) guessed = 'US';
  else if (/(\bjp\b|japan|tokyo|osaka)/.test(hint)) guessed = 'JP';
  else if (/(\bhk\b|hongkong|hong kong)/.test(hint)) guessed = 'HK';
  else if (/(\bkr\b|korea|seoul)/.test(hint)) guessed = 'KR';
  else if (/(\bde\b|germany|frankfurt)/.test(hint)) guessed = 'DE';
  else if (/(\bgb\b|\buk\b|london)/.test(hint)) guessed = 'GB';
  else if (/(\bau\b|sydney|melbourne)/.test(hint)) guessed = 'AU';
  else if (/(\bca\b|canada|toronto|vancouver)/.test(hint)) guessed = 'CA';
  else if (/(\bnl\b|amsterdam)/.test(hint)) guessed = 'NL';
  else if (/(\bfr\b|paris)/.test(hint)) guessed = 'FR';

  const m = getRegionMeta(guessed);
  return { code: m.code, lat: m.lat, lon: m.lon, label: m.name };
}

// Crisp inline SVG flags so macOS & Windows 11 render sharp colorful flags identically
export const RegionFlag: React.FC<{ code: string; width?: number; height?: number }> = ({
  code,
  width = 18,
  height = 13,
}) => {
  const c = (code || '').toUpperCase();
  const baseProps = {
    width,
    height,
    viewBox: '0 0 24 16',
    style: {
      borderRadius: 2.5,
      flexShrink: 0,
      display: 'inline-block',
      boxShadow: '0 0 0 0.75px rgba(148,163,184,0.28)',
    } as React.CSSProperties,
  };

  if (c === 'LAN') {
    return (
      <svg {...baseProps}>
        <rect width="24" height="16" fill="#0f766e" />
        <path d="M12 3.2L5.5 8.5h1.8V13h3.2v-2.8h3V13h3.2V8.5h1.8L12 3.2z" fill="#ccfbf1" />
      </svg>
    );
  }
  if (c === 'UNRAID') {
    return (
      <svg {...baseProps}>
        <rect width="24" height="16" fill="#2b140d" />
        <rect x="4" y="5" width="1.6" height="6" rx="0.6" fill="#f97316" />
        <rect x="7" y="7" width="1.6" height="4" rx="0.6" fill="#fb923c" />
        <rect x="10" y="9" width="1.6" height="2" rx="0.6" fill="#fdba74" />
        <rect x="12.4" y="5" width="1.6" height="2" rx="0.6" fill="#fdba74" />
        <rect x="15.4" y="5" width="1.6" height="4" rx="0.6" fill="#fb923c" />
        <rect x="18.4" y="5" width="1.6" height="6" rx="0.6" fill="#f97316" />
      </svg>
    );
  }
  if (c === 'SG') {
    return (
      <svg {...baseProps}>
        <rect width="24" height="8" fill="#ef4444" />
        <rect y="8" width="24" height="8" fill="#f8fafc" />
        <circle cx="6.2" cy="4.2" r="2.4" fill="#ffffff" />
        <circle cx="7.1" cy="4.2" r="2.0" fill="#ef4444" />
        <circle cx="8.6" cy="3.1" r="0.55" fill="#ffffff" />
        <circle cx="9.9" cy="4.1" r="0.55" fill="#ffffff" />
        <circle cx="8.6" cy="5.3" r="0.55" fill="#ffffff" />
      </svg>
    );
  }
  if (c === 'TW') {
    return (
      <svg {...baseProps}>
        <rect width="24" height="16" fill="#dc2626" />
        <rect width="12" height="8.5" fill="#1e3a8a" />
        <circle cx="6" cy="4.25" r="2.1" fill="#ffffff" />
        <circle cx="6" cy="4.25" r="1.45" fill="#1e3a8a" />
        <circle cx="6" cy="4.25" r="1.05" fill="#ffffff" />
      </svg>
    );
  }
  if (c === 'US') {
    return (
      <svg {...baseProps}>
        <rect width="24" height="16" fill="#f8fafc" />
        {[0, 2.46, 4.92, 7.38, 9.84, 12.3, 14.76].map((y, idx) => (
          <rect key={idx} y={y} width="24" height="1.25" fill="#dc2626" />
        ))}
        <rect width="10.5" height="8.6" fill="#1e3a8a" />
        <circle cx="2.5" cy="2.2" r="0.6" fill="#ffffff" />
        <circle cx="5.2" cy="2.2" r="0.6" fill="#ffffff" />
        <circle cx="7.9" cy="2.2" r="0.6" fill="#ffffff" />
        <circle cx="3.8" cy="4.3" r="0.6" fill="#ffffff" />
        <circle cx="6.5" cy="4.3" r="0.6" fill="#ffffff" />
        <circle cx="2.5" cy="6.4" r="0.6" fill="#ffffff" />
        <circle cx="5.2" cy="6.4" r="0.6" fill="#ffffff" />
        <circle cx="7.9" cy="6.4" r="0.6" fill="#ffffff" />
      </svg>
    );
  }
  if (c === 'JP') {
    return (
      <svg {...baseProps}>
        <rect width="24" height="16" fill="#f8fafc" />
        <circle cx="12" cy="8" r="4.4" fill="#dc2626" />
      </svg>
    );
  }
  if (c === 'CN') {
    return (
      <svg {...baseProps}>
        <rect width="24" height="16" fill="#dc2626" />
        <polygon points="5.2,2.6 5.9,4.7 8.1,4.7 6.3,6 7,8.1 5.2,6.8 3.4,8.1 4.1,6 2.3,4.7 4.5,4.7" fill="#facc15" />
        <circle cx="9.6" cy="3.1" r="0.6" fill="#facc15" />
        <circle cx="10.8" cy="4.7" r="0.6" fill="#facc15" />
        <circle cx="10.5" cy="6.6" r="0.6" fill="#facc15" />
        <circle cx="9.2" cy="7.9" r="0.6" fill="#facc15" />
      </svg>
    );
  }
  if (c === 'HK') {
    return (
      <svg {...baseProps}>
        <rect width="24" height="16" fill="#dc2626" />
        <circle cx="12" cy="8" r="3.4" fill="none" stroke="#ffffff" strokeWidth="1.6" strokeDasharray="2.8 1.5" />
        <circle cx="12" cy="8" r="1.1" fill="#ffffff" />
      </svg>
    );
  }
  if (c === 'DE') {
    return (
      <svg {...baseProps}>
        <rect width="24" height="5.34" fill="#111827" />
        <rect y="5.34" width="24" height="5.34" fill="#dc2626" />
        <rect y="10.67" width="24" height="5.34" fill="#facc15" />
      </svg>
    );
  }
  if (c === 'FR') {
    return (
      <svg {...baseProps}>
        <rect width="8" height="16" fill="#1d4ed8" />
        <rect x="8" width="8" height="16" fill="#f8fafc" />
        <rect x="16" width="8" height="16" fill="#dc2626" />
      </svg>
    );
  }
  if (c === 'NL') {
    return (
      <svg {...baseProps}>
        <rect width="24" height="5.34" fill="#dc2626" />
        <rect y="5.34" width="24" height="5.34" fill="#f8fafc" />
        <rect y="10.67" width="24" height="5.34" fill="#1d4ed8" />
      </svg>
    );
  }
  if (c === 'GB') {
    return (
      <svg {...baseProps}>
        <rect width="24" height="16" fill="#1e3a8a" />
        <path d="M0 0L24 16M24 0L0 16" stroke="#ffffff" strokeWidth="2.8" />
        <path d="M0 0L24 16M24 0L0 16" stroke="#dc2626" strokeWidth="1.2" />
        <path d="M12 0V16M0 8H24" stroke="#ffffff" strokeWidth="4.2" />
        <path d="M12 0V16M0 8H24" stroke="#dc2626" strokeWidth="2.4" />
      </svg>
    );
  }
  if (c === 'AU') {
    return (
      <svg {...baseProps}>
        <rect width="24" height="16" fill="#1e3a8a" />
        <rect width="11" height="7.5" fill="#1d4ed8" />
        <path d="M5.5 0V7.5M0 3.75H11" stroke="#ffffff" strokeWidth="1.8" />
        <path d="M5.5 0V7.5M0 3.75H11" stroke="#dc2626" strokeWidth="0.9" />
        <circle cx="17.5" cy="5.5" r="0.9" fill="#ffffff" />
        <circle cx="19.8" cy="8.2" r="0.8" fill="#ffffff" />
        <circle cx="16.2" cy="9.4" r="0.8" fill="#ffffff" />
        <circle cx="18.1" cy="12.2" r="1.0" fill="#ffffff" />
        <circle cx="5.5" cy="11.6" r="1.2" fill="#ffffff" />
      </svg>
    );
  }
  if (c === 'CA') {
    return (
      <svg {...baseProps}>
        <rect width="6.5" height="16" fill="#dc2626" />
        <rect x="6.5" width="11" height="16" fill="#f8fafc" />
        <rect x="17.5" width="6.5" height="16" fill="#dc2626" />
        <polygon points="12,3.6 13.3,6.6 15.6,6.2 14,8.6 15,10.2 12.6,9.8 12.6,12.6 11.4,12.6 11.4,9.8 9,10.2 10,8.6 8.4,6.2 10.7,6.6" fill="#dc2626" />
      </svg>
    );
  }
  if (c === 'KR') {
    return (
      <svg {...baseProps}>
        <rect width="24" height="16" fill="#f8fafc" />
        {/* Four iconic Taegeukgi corner trigrams so KR is instantly distinct from JP */}
        <g stroke="#0f172a" strokeWidth="1.05" strokeLinecap="butt">
          <g transform="translate(4.8 4.1) rotate(-34)">
            <line x1="-2.3" y1="-1.4" x2="2.3" y2="-1.4" />
            <line x1="-2.3" y1="0" x2="2.3" y2="0" />
            <line x1="-2.3" y1="1.4" x2="2.3" y2="1.4" />
          </g>
          <g transform="translate(19.2 4.1) rotate(34)">
            <line x1="-2.3" y1="-1.4" x2="-0.3" y2="-1.4" />
            <line x1="0.3" y1="-1.4" x2="2.3" y2="-1.4" />
            <line x1="-2.3" y1="0" x2="2.3" y2="0" />
            <line x1="-2.3" y1="1.4" x2="-0.3" y2="1.4" />
            <line x1="0.3" y1="1.4" x2="2.3" y2="1.4" />
          </g>
          <g transform="translate(4.8 11.9) rotate(34)">
            <line x1="-2.3" y1="-1.4" x2="2.3" y2="-1.4" />
            <line x1="-2.3" y1="0" x2="-0.3" y2="0" />
            <line x1="0.3" y1="0" x2="2.3" y2="0" />
            <line x1="-2.3" y1="1.4" x2="2.3" y2="1.4" />
          </g>
          <g transform="translate(19.2 11.9) rotate(-34)">
            <line x1="-2.3" y1="-1.4" x2="-0.3" y2="-1.4" />
            <line x1="0.3" y1="-1.4" x2="2.3" y2="-1.4" />
            <line x1="-2.3" y1="0" x2="-0.3" y2="0" />
            <line x1="0.3" y1="0" x2="2.3" y2="0" />
            <line x1="-2.3" y1="1.4" x2="-0.3" y2="1.4" />
            <line x1="0.3" y1="1.4" x2="2.3" y2="1.4" />
          </g>
        </g>
        <circle cx="12" cy="8" r="3.6" fill="#dc2626" />
        <path d="M8.4 8a3.6 3.6 0 0 0 7.2 0 1.8 1.8 0 0 1-3.6 0 1.8 1.8 0 0 0-3.6 0z" fill="#1d4ed8" />
      </svg>
    );
  }
  if (c === 'RU') {
    return (
      <svg {...baseProps}>
        <rect width="24" height="5.34" fill="#f8fafc" />
        <rect y="5.34" width="24" height="5.34" fill="#1d4ed8" />
        <rect y="10.67" width="24" height="5.34" fill="#dc2626" />
      </svg>
    );
  }
  if (c === 'CH') {
    return (
      <svg {...baseProps}>
        <rect width="24" height="16" fill="#dc2626" />
        <rect x="10" y="3.5" width="4" height="9" fill="#ffffff" />
        <rect x="7.5" y="6" width="9" height="4" fill="#ffffff" />
      </svg>
    );
  }
  if (c === 'SE') {
    return (
      <svg {...baseProps}>
        <rect width="24" height="16" fill="#1d4ed8" />
        <rect x="7" width="3.2" height="16" fill="#facc15" />
        <rect y="6.4" width="24" height="3.2" fill="#facc15" />
      </svg>
    );
  }
  if (c === 'FI') {
    return (
      <svg {...baseProps}>
        <rect width="24" height="16" fill="#f8fafc" />
        <rect x="7" width="3.4" height="16" fill="#1d4ed8" />
        <rect y="6.3" width="24" height="3.4" fill="#1d4ed8" />
      </svg>
    );
  }

  // Fallback crisp ISO badge for any other region
  return (
    <svg {...baseProps}>
      <rect width="24" height="16" fill="#334155" />
      <text
        x="12"
        y="11.2"
        textAnchor="middle"
        fill="#f8fafc"
        fontSize="8.5"
        fontWeight="700"
        fontFamily="ui-monospace, SFMono-Regular, Menlo, monospace"
      >
        {c.slice(0, 2) || '??'}
      </text>
    </svg>
  );
};
