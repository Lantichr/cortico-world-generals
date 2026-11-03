/** Stable JSON encoding for scenario, script and trace hashes. */
import { createHash } from 'node:crypto';

export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('cannot hash a non-finite number');
  return JSON.stringify(value);
}

export function hashValue(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}
