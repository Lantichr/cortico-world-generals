/** Append-only local match journals. Raw identities are replaced with keyed fingerprints. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { engineSha256 } from './referee/referee.mjs';
import { rulesEngineSha256 } from './rules-engine.mjs';

const ID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/;
export function sourceVersion() {
  const files = {};
  for (const name of ['server.mjs', 'protocol.mjs', 'referee-adapter.mjs', 'maps.mjs', 'scenarios.mjs', 'replay-store.mjs', 'rules-engine.mjs',
    '../../src/teams.ts', 'engine-snapshots.mjs', 'referee/engine-loader.mjs', 'referee/referee.mjs', 'referee/maps.mjs']) {
    files[name] = createHash('sha256').update(fs.readFileSync(new URL(name, import.meta.url))).digest('hex');
  }
  return { engineSha256, rulesEngineSha256, files };
}
export const stateHash = (state) => createHash('sha256').update(JSON.stringify(state)).digest('hex');

export class ReplayStore {
  constructor(dir) {
    this.dir = path.resolve(dir);
    fs.mkdirSync(this.dir, { recursive: true });
    this.lockFile = path.join(this.dir, '.lock');
    if (fs.existsSync(this.lockFile)) {
      const pid = Number(fs.readFileSync(this.lockFile, 'utf8'));
      let alive = true;
      try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') alive = false; }
      if (alive) throw new Error('replay directory is already in use');
      fs.unlinkSync(this.lockFile);
    }
    fs.writeFileSync(this.lockFile, String(process.pid), { flag: 'wx', mode: 0o600 });
    try {
      const keyFile = path.join(this.dir, '.auth-key');
      if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, randomBytes(32), { flag: 'wx', mode: 0o600 });
      this.key = fs.readFileSync(keyFile);
      this.version = sourceVersion();
      this.index = new Map();
      for (const filename of fs.readdirSync(this.dir).filter((f) => f.endsWith('.jsonl') && ID.test(f.slice(0, -6)))) {
        const id = filename.slice(0, -6), file = this.file(id);
        const bytes = fs.readFileSync(file);
        if (bytes.length && bytes.at(-1) !== 10) fs.truncateSync(file, bytes.lastIndexOf(10) + 1);
        const record = this.load(id);
        if (!record) continue;
        if (!record.result) {
          const result = { winner: null, winnerName: null, reason: 'aborted', censorReason: 'server_restart',
            turn: record.frames.at(-1)?.turnAfter ?? 1, endedAt: Date.now() };
          this.append(id, { kind: 'result', result });
          record.result = result;
        }
        this.index.set(id, this.summary(record));
      }
    } catch (error) { this.close(); throw error; }
  }
  file(id) {
    if (!ID.test(id)) throw new Error('invalid replay id');
    return path.join(this.dir, `${id}.jsonl`);
  }
  fingerprint(privateId) { return createHmac('sha256', this.key).update(privateId).digest('hex'); }
  participant(record, privateId) {
    if (typeof privateId !== 'string') return null;
    const fingerprint = this.fingerprint(privateId);
    return record.participants.find((p) => p.fingerprint === fingerprint) ?? null;
  }
  summary(record) {
    return { id: record.id, roomId: record.roomId, createdAt: record.createdAt,
      players: record.players, participants: record.participants, result: record.result };
  }
  begin(record, metadata) {
    const header = { ...record, participants: record.participants.map((p) => ({ playerIndex: p.playerIndex,
      fingerprint: this.fingerprint(p.privateId) })), frames: undefined, result: undefined,
      truncated: false, metadata: { ...metadata, source: this.version } };
    fs.writeFileSync(this.file(record.id), JSON.stringify({ kind: 'header', version: 1, record: header }) + '\n', { flag: 'wx', mode: 0o600 });
    this.index.set(record.id, this.summary({ ...header, result: null }));
  }
  append(id, entry) {
    fs.appendFileSync(this.file(id), JSON.stringify({ at: Date.now(), ...entry }) + '\n');
    if (entry.kind === 'result') {
      const item = this.index.get(id);
      if (item) item.result = entry.result;
      const fd = fs.openSync(this.file(id), 'r+');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
  }
  load(id) {
    if (!ID.test(id) || !fs.existsSync(this.file(id))) return null;
    const entries = fs.readFileSync(this.file(id), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    if (!entries.length || entries[0].kind !== 'header' || entries[0].version !== 1) throw new Error('invalid replay journal');
    return { ...entries[0].record, frames: entries.filter((e) => e.kind === 'tick').map((e) => e.frame),
      journal: entries.slice(1),
      result: entries.findLast((e) => e.kind === 'result')?.result ?? null, truncated: false };
  }
  close() {
    if (this.lockFile && fs.existsSync(this.lockFile)) fs.unlinkSync(this.lockFile);
    this.lockFile = null;
  }
}
