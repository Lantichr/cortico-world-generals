/** Freezes the acceptance executor and the actual policy source used by one run. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { hashValue } from './canonical.mjs';

const acceptanceDir = fileURLToPath(new URL('./', import.meta.url));
const defaultToolDir = fileURLToPath(new URL('../', import.meta.url));
const defaultRepoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const digest = (value) => createHash('sha256').update(value).digest('hex');

function collect(directory, extensions, files, { skip = new Set() } = {}) {
  if (!fs.existsSync(directory)) return files;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (skip.has(entry.name) || entry.name === '__pycache__') continue;
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) collect(file, extensions, files, { skip });
    else if (entry.isFile() && extensions.some((extension) => entry.name.endsWith(extension))) files.push(file);
  }
  return files;
}

function readFiles(entries, name) {
  const files = {};
  for (const [relative, file] of entries) {
    if (!fs.existsSync(file)) throw new Error(`missing ${name} source: ${relative}`);
    files[relative] = digest(fs.readFileSync(file));
  }
  return files;
}
function relativeFiles(root, relativePaths, name) {
  return readFiles(relativePaths.map((relative) => [relative, path.join(root, relative)]), name);
}
function cityHalfFiles({ toolDir, repoRoot }) {
  const required = ['src/agent/city-half.ts', 'src/agent/python-channel.ts', 'src/agent/contracts.ts', 'src/agent/strategy.ts',
    'src/agent/city-half/adapter.py', 'src/agent/city-half/backend.py', 'src/agent/city-half/vendor/bot_blob.py',
    'src/agent/city-half/vendor/base/bot_moves.py', 'src/agent/city-half/vendor/base/client/map.py'];
  const files = relativeFiles(repoRoot, required, 'city-half');
  const python = collect(path.join(repoRoot, 'src/agent/city-half'), ['.py', '.ts'], []);
  if (!python.length || !fs.existsSync(path.join(repoRoot, 'src/agent/city-half/vendor/base')))
    throw new Error('missing city-half source tree or vendor/base');
  for (const file of python) files[path.relative(repoRoot, file).replaceAll('\\', '/')] = digest(fs.readFileSync(file));
  files['practice/profiles.mjs'] = digest(fs.readFileSync(path.join(toolDir, 'practice/profiles.mjs')));
  return files;
}

export function acceptanceSource() {
  const files = {};
  for (const name of fs.readdirSync(acceptanceDir).filter((entry) => entry.endsWith('.mjs')).sort())
    files[name] = digest(fs.readFileSync(path.join(acceptanceDir, name)));
  return { hash: hashValue(files), files };
}

/** Hashes the exact implementation files the named profile loads, not only the scenario or engine. */
export function policySource(profile, metadata = {}, roots = {}) {
  if (profile === 'injected') return { hash: hashValue({ injected: true }), files: {}, source: null };
  const toolDir = roots.toolDir ?? defaultToolDir, repoRoot = roots.repoRoot ?? defaultRepoRoot;
  if (metadata.source?.files) {
    const files = { ...metadata.source.files,
      ...relativeFiles(toolDir, ['practice/profiles.mjs', 'practice/rules.mjs',
        ...(metadata.ruleCompatibility ? ['practice/rule-policy.mjs'] : [])], profile),
      ...relativeFiles(repoRoot, ['src/teams.ts', 'src/agent/team-policy.ts', 'src/agent/strategy.ts'], profile) };
    return { hash: hashValue(files), files, source: metadata.source };
  }
  if (profile === 'city-half-1') {
    const files = cityHalfFiles({ toolDir, repoRoot });
    return { hash: hashValue(files), files, source: null };
  }
  const relative = profile === 'easy'
    ? ['practice/profiles.mjs', 'practice/easy.mjs', 'practice/rules.mjs']
    : ['practice/profiles.mjs'];
  const files = relativeFiles(toolDir, relative, profile);
  return { hash: hashValue(files), files, source: null };
}
