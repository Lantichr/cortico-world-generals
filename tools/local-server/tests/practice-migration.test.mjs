import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('saved old easy rosters migrate only with write, preserve IDs and options, and back up original bytes', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'practice-migration-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'roster.json'), input = [
    { id: 'easy', command: ['node', 'practice/rpc-agent.mjs', '--profile', 'easy'], version: 'local-easy/1', init: { seed: 27 } },
    { id: 'old', command: ['node', 'practice/rpc-agent.mjs', '--profile', 's1-old'], version: 'retained' },
    { id: 'external', command: ['other-program', '--profile', 'easy'], version: 'retained' },
    { id: 'new-easy', command: ['node', 'practice/rpc-agent.mjs', '--profile', 'easy'], version: 'local-easy/2' },
  ];
  const before = JSON.stringify(input); fs.writeFileSync(file, before);
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/migrate-practice-profiles.mjs', import.meta.url)), file, ...args],
    { encoding: 'utf8', windowsHide: true });
  assert.equal(run().status, 0); assert.equal(fs.readFileSync(file, 'utf8'), before); assert.deepEqual(fs.readdirSync(dir), ['roster.json']);
  assert.equal(run('--write').status, 0);
  const result = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(result, [{ ...input[0], command: ['node', 'practice/rpc-agent.mjs', '--profile', 'naive'], version: 'local-naive/1' }, ...input.slice(1)]);
  const backup = fs.readdirSync(dir).find(name => name.endsWith('.bak'));
  assert.equal(fs.readFileSync(path.join(dir, backup), 'utf8'), before);
  assert.equal(run('--write').status, 0); assert.equal(fs.readdirSync(dir).filter(name => name.endsWith('.bak')).length, 1);
  assert.notEqual(run('--unknown').status, 0);
});
