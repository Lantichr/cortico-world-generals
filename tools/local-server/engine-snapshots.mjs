/** Pinned external replay engines. Downloaded source is operator-owned cache, never distributed. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

export const snapshots = Object.freeze([
  { version: '31.4.3', sha256: '01b18b3879edab11c1464ac58d1888050a1d48336f855f2e5682d17b94e5bbc7',
    url: 'https://generals.io/generals-main-prod-v31.4.3-485dbf55.js' },
  { version: '31.4.5', sha256: '777be342300996f23a97e540248fa9765ab7f59534b0a7b2bc80f738ea325e8f',
    url: 'https://generals.io/generals-main-prod-v31.4.5-e5c53eb3.js' },
]);
export const defaultEngineDir = fileURLToPath(new URL('./.cache/engines/', import.meta.url));
export const snapshotName = (spec) => `official-client-${spec.version}.js`;
export function verifySnapshot(bytes, spec) {
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== spec.sha256) throw new Error(`Engine ${spec.version} SHA256 mismatch: expected ${spec.sha256}, got ${actual}`);
  return bytes;
}
export function readSnapshot(version, dir = process.env.CORTICO_GENERALS_ENGINE_DIR ?? defaultEngineDir) {
  const spec = snapshots.find((entry) => entry.version === version);
  const file = path.join(dir, snapshotName(spec));
  let bytes;
  try { bytes = fs.readFileSync(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(`Missing ${file}. Run node scripts/prepare-engines.mjs --from <snapshot-directory> or --download in tools/local-server.`);
  }
  return verifySnapshot(bytes, spec).toString('utf8');
}
