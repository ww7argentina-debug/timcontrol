import { TrafficBillingMode } from './protocol';

export const GIB = 1024 * 1024 * 1024;
export const TIB = 1024 * GIB;

export function formatBytesShort(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes < 100 * 1024 * 1024 ? 1 : 0)} MB`;
  if (bytes < 1024 * 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024 * 1024 * 1024)).toFixed(2)} TB`;
}

export function formatCycleRangeShort(startISO: string, endISO: string): string {
  // endISO is exclusive next-reset date; display inclusive last day (end - 1 day)
  const partsS = startISO.split('-');
  const partsE = endISO.split('-');
  if (partsS.length !== 3 || partsE.length !== 3) return `${startISO} ~ ${endISO}`;
  const endDate = new Date(Number(partsE[0]), Number(partsE[1]) - 1, Number(partsE[2]));
  endDate.setDate(endDate.getDate() - 1);
  const em = String(endDate.getMonth() + 1).padStart(2, '0');
  const ed = String(endDate.getDate()).padStart(2, '0');
  return `${partsS[1]}/${partsS[2]} – ${em}/${ed}`;
}

export function billingModeLabel(mode?: TrafficBillingMode): string {
  switch (mode) {
    case 'tx':
      return '仅计出站 ↑';
    case 'rx':
      return '仅计入站 ↓';
    case 'max':
      return '单向较大值';
    default:
      return '双向合计';
  }
}

export function computeBilledBytes(rx: number, tx: number, mode?: TrafficBillingMode): number {
  const safeRx = Number.isFinite(rx) && rx > 0 ? rx : 0;
  const safeTx = Number.isFinite(tx) && tx > 0 ? tx : 0;
  switch (mode) {
    case 'tx':
      return safeTx;
    case 'rx':
      return safeRx;
    case 'max':
      return Math.max(safeRx, safeTx);
    default:
      return safeRx + safeTx;
  }
}

export function formatDayShort(isoDate: string): string {
  const parts = isoDate.split('-');
  if (parts.length !== 3) return isoDate;
  return `${parts[1]}/${parts[2]}`;
}

export function formatHourFull(hourKey: string): string {
  // "2026-12-06T15" -> "12/06 15:00"
  const [datePart, hourPart] = hourKey.split('T');
  if (!datePart || !hourPart) return hourKey;
  return `${formatDayShort(datePart)} ${hourPart}:00`;
}

export function meterTone(pct: number): 'ok' | 'warn' | 'crit' {
  if (pct >= 85) return 'crit';
  if (pct >= 60) return 'warn';
  return 'ok';
}
