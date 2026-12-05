export function normalizeVersion(v?: string): string {
  const cleaned = (v || '').trim().replace(/^v/i, '');
  if (!/^\d/.test(cleaned)) return '';
  return cleaned;
}

/**
 * Compares two semver strings (e.g. "0.4.6" vs "0.5.2").
 * Returns -1 if a < b, 0 if equal, 1 if a > b.
 */
export function compareVersions(a?: string, b?: string): number {
  const pa = normalizeVersion(a)
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const pb = normalizeVersion(b)
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da < db) return -1;
    if (da > db) return 1;
  }
  return 0;
}

export function isVersionOlder(current?: string, target?: string): boolean {
  const c = normalizeVersion(current);
  const t = normalizeVersion(target);
  if (!c || !t) return false;
  return compareVersions(c, t) < 0;
}
