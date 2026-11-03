#!/usr/bin/env node
/** Preserve old easy behavior in saved RPC rosters; IDs and schedules remain unchanged. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export function migrateRoster(value) {
  if (!Array.isArray(value)) throw new Error('Expected a roster array');
  const roster = structuredClone(value);
  for (const entry of roster) {
    if (!entry || !Array.isArray(entry.command) || entry.command.some(arg => typeof arg !== 'string')) throw new Error('Invalid roster command');
    if (!entry.command.some(arg => /(?:^|[/\\])practice[/\\]rpc-agent\.mjs$/.test(arg))) continue;
    const flag = entry.command.indexOf('--profile');
    if (flag < 0 || entry.command[flag + 1] !== 'easy') continue;
    const revision = /^local-easy\/(\d+)$/.exec(entry.version ?? '');
    if (revision && Number(revision[1]) >= 2) continue;
    entry.command[flag + 1] = 'naive';
    if (entry.version === 'local-easy/1') entry.version = 'local-naive/1';
  }
  return roster;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [file, ...flags] = process.argv.slice(2);
  if (!file || flags.some(flag => flag !== '--write')) throw new Error('Usage: node scripts/migrate-practice-profiles.mjs <roster.json> [--write]');
  const target = path.resolve(file), before = fs.readFileSync(target, 'utf8'), input = JSON.parse(before), output = migrateRoster(input);
  if (JSON.stringify(input) === JSON.stringify(output)) console.log('Roster already matches; no files changed.');
  else if (!flags.includes('--write')) console.log(`Dry run: would change old easy entries to naive in ${target}; --write creates a backup.`);
  else {
    const nonce = randomUUID(), backup = `${target}.${nonce}.bak`, temporary = `${target}.${nonce}.tmp`;
    fs.copyFileSync(target, backup);
    try {
      fs.writeFileSync(temporary, JSON.stringify(output, null, 2) + '\n', { flag: 'wx', mode: fs.statSync(target).mode });
      fs.renameSync(temporary, target);
    } catch (error) { try { fs.unlinkSync(temporary); } catch {} throw error; }
    console.log(`Updated ${target}; backup: ${backup}`);
  }
}
