#!/usr/bin/env node
/** Explicit setup only: validate both pinned sources before replacing the local cache. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { snapshots, snapshotName, defaultEngineDir, verifySnapshot } from '../engine-snapshots.mjs';

export async function prepareEngines({ fromDir, download = false, targetDir = defaultEngineDir }) {
  if (!!fromDir === download) throw new Error('Choose exactly one of --from <directory> or --download');
  const sources = [];
  for (const spec of snapshots) {
    let bytes;
    if (fromDir) bytes = await fs.readFile(path.join(fromDir, snapshotName(spec)));
    else {
      const response = await fetch(spec.url, { signal: AbortSignal.timeout(60000) });
      if (!response.ok) throw new Error(`Engine ${spec.version}: HTTP ${response.status}; use --from with an archived snapshot directory`);
      bytes = Buffer.from(await response.arrayBuffer());
    }
    sources.push({ spec, bytes: verifySnapshot(bytes, spec) });
  }
  await fs.mkdir(targetDir, { recursive: true });
  for (const { spec, bytes } of sources) {
    const dest = path.join(targetDir, snapshotName(spec)), temp = `${dest}.${randomUUID()}.tmp`;
    try { await fs.writeFile(temp, bytes, { flag: 'wx' }); await fs.rename(temp, dest); }
    finally { await fs.rm(temp, { force: true }); }
  }
  return sources.map(({ spec }) => ({ version: spec.version, sha256: spec.sha256 }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const argv = process.argv.slice(2), options = {};
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--download') options.download = true;
      else if (argv[i] === '--from' && argv[i + 1]) options.fromDir = path.resolve(argv[++i]);
      else if (argv[i] === '--target' && argv[i + 1]) options.targetDir = path.resolve(argv[++i]);
      else if (argv[i] === '--help') {
        console.log('node scripts/prepare-engines.mjs (--from <directory> | --download) [--target <cache-directory>]');
        process.exit(0);
      } else throw new Error(`Unknown or incomplete option: ${argv[i]}`);
    }
    console.log(JSON.stringify(await prepareEngines(options), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
