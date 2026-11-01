import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { snapshots, readSnapshot, snapshotName, verifySnapshot } from '../engine-snapshots.mjs';
import { prepareEngines } from '../scripts/prepare-engines.mjs';

test('snapshot setup copies verified sources and rejects corrupt input before changing the cache', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'generals-engines-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const fromDir = path.join(dir, 'source'), targetDir = path.join(dir, 'cache');
  await fs.mkdir(fromDir);
  for (const spec of snapshots) await fs.writeFile(path.join(fromDir, snapshotName(spec)), readSnapshot(spec.version));
  await prepareEngines({ fromDir, targetDir });
  for (const spec of snapshots) assert.equal(readSnapshot(spec.version, targetDir), readSnapshot(spec.version));
  await fs.writeFile(path.join(fromDir, snapshotName(snapshots[1])), 'corrupted');
  await assert.rejects(prepareEngines({ fromDir, targetDir }), /SHA256 mismatch/);
  for (const spec of snapshots) assert.equal(readSnapshot(spec.version, targetDir), readSnapshot(spec.version));
  assert.throws(() => verifySnapshot(Buffer.from('corrupted'), snapshots[0]), /SHA256 mismatch/);
  assert.throws(() => readSnapshot(snapshots[0].version, path.join(dir, 'missing')), /prepare-engines/);
});

test('CLI help works before engine setup and startup explains missing snapshots', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'generals-no-engines-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const options = { encoding: 'utf8', env: { ...process.env, CORTICO_GENERALS_ENGINE_DIR: dir }, timeout: 10000 };
  const help = spawnSync(process.execPath, [cli, '--help'], options);
  assert.equal(help.status, 0, help.stderr);
  const startup = spawnSync(process.execPath, [cli, '--port', '0'], options);
  assert.equal(startup.status, 1);
  assert.match(startup.stderr, /Missing .*prepare-engines/);
});
