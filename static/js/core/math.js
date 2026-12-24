/* Small numeric helpers replacing the pandas/numpy idioms used by the model. */

export function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function clip(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

export function clipArr(values, low, high) {
  return values.map((v) => clip(v, low, high));
}

export function sum(values, start = 0) {
  let total = start;
  for (const v of values) total += v;
  return total;
}

export function mean(values) {
  return values.length ? sum(values) / values.length : 0;
}

/** Median with the same rule as numpy/pandas (average of the middle pair). */
export function median(values) {
  const clean = values.filter((v) => Number.isFinite(v));
  if (!clean.length) return 0;
  const sorted = [...clean].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function round(value, digits = 0) {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  // Avoid float artefacts like 0.30000000000000004 in the JSON payloads.
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function unique(values) {
  return [...new Set(values)];
}

export function groupBy(rows, keyFn) {
  const map = new Map();
  for (const row of rows) {
    const key = keyFn(row);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  return map;
}

export function sumBy(rows, keyFn) {
  return sum(rows.map(keyFn));
}

export function sortBy(rows, keyFn, desc = false) {
  const copy = [...rows];
  copy.sort((a, b) => {
    const va = keyFn(a);
    const vb = keyFn(b);
    if (typeof va === 'string' || typeof vb === 'string') {
      return (desc ? -1 : 1) * String(va).localeCompare(String(vb));
    }
    return (desc ? -1 : 1) * ((va ?? 0) - (vb ?? 0));
  });
  return copy;
}

export function arrEq(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
