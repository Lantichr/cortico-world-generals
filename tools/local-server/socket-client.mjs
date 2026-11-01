/** Engine.IO 4 / Socket.IO client used by local tournament adapters and protocol tests. */

import { once } from 'node:events';
import { WebSocket } from 'ws';

export class ProtocolClient {
  constructor(url, label = 'client') {
    this.url = url;
    this.label = label;
    this.ws = null;
    this.ready = false;
    this.closed = false;
    this.pending = [];
    this.queue = [];
    this.waiters = [];
    this.raw = [];
  }

  async connect() {
    const ws = new WebSocket(this.url, { maxPayload: 4 * 1024 * 1024 });
    this.ws = ws;
    const opened = new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.on('message', (raw) => this.onPacket(raw.toString()));
    ws.on('close', () => {
      this.closed = true;
      this.ready = false;
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`${this.label} closed while waiting for ${waiter.name}`));
      }
    });
    await opened;
    await this.waitFor('__namespace__', () => true, 2000);
    return this;
  }

  onPacket(text) {
    this.raw.push(text);
    if (text.startsWith('0')) {
      this.ws.send('40');
      return;
    }
    if (text === '2') {
      this.ws.send('3');
      return;
    }
    if (text.startsWith('40')) {
      this.ready = true;
      this.deliver({ name: '__namespace__', args: [] });
      return;
    }
    if (text.startsWith('42')) {
      const body = JSON.parse(text.slice(2));
      if (!Array.isArray(body) || typeof body[0] !== 'string') throw new Error('bad server event');
      this.deliver({ name: body[0], args: body.slice(1) });
      return;
    }
    if (text === '41' || text === '1' || text.startsWith('44')) {
      this.ready = false;
      this.ws.close();
    }
  }

  deliver(event) {
    for (let i = 0; i < this.waiters.length; i++) {
      const waiter = this.waiters[i];
      if (waiter.name !== event.name) continue;
      let matches = true;
      try { matches = waiter.predicate(event); } catch { matches = false; }
      if (!matches) continue;
      this.waiters.splice(i, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(event);
      return;
    }
    this.queue.push(event);
  }

  waitFor(name, predicate = () => true, timeoutMs = 2000) {
    for (let i = 0; i < this.queue.length; i++) {
      const event = this.queue[i];
      if (event.name !== name) continue;
      let matches = true;
      try { matches = predicate(event); } catch { matches = false; }
      if (!matches) continue;
      this.queue.splice(i, 1);
      return Promise.resolve(event);
    }
    return new Promise((resolve, reject) => {
      const waiter = { name, predicate, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error(`${this.label} timed out waiting for ${name}; saw ${this.queue.map((entry) => entry.name).join(',')}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  drain(name) {
    const removed = [];
    this.queue = this.queue.filter((event) => {
      if (event.name !== name) return true;
      removed.push(event);
      return false;
    });
    return removed;
  }

  async noEvent(name, timeoutMs = 120) {
    try {
      const event = await this.waitFor(name, () => true, timeoutMs);
      throw new Error(`${this.label} unexpectedly received ${name}: ${JSON.stringify(event.args)}`);
    } catch (error) {
      if (/timed out/.test(String(error.message))) return;
      throw error;
    }
  }

  send(name, ...args) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.ready) {
      throw new Error(`${this.label} is not connected`);
    }
    this.ws.send('42' + JSON.stringify([name, ...args]));
  }

  setUsername(privateId, username) {
    this.send('set_username', privateId, username);
  }

  async joinAndName(room, privateId, username) {
    this.setUsername(privateId, username);
    const reply = await this.waitFor('error_set_username');
    if (reply.args[0] !== '') throw new Error(`username rejected: ${reply.args[0]}`);
    this.send('join_private', room, privateId);
    const joined = await this.waitFor('joined');
    const update = await this.waitFor('queue_update');
    return { joined, update };
  }

  ready_(room, enabled = true) {
    this.send('set_force_start', room, enabled);
  }

  attack(from, to, half, attackIndex) {
    this.send('attack', from, to, half, attackIndex);
  }

  clearMoves() {
    this.send('clear_moves');
  }

  leaveGame() {
    this.send('leave_game');
  }

  async close() {
    if (!this.ws) return;
    const ws = this.ws;
    if (ws.readyState === WebSocket.CLOSED) return;
    const closed = once(ws, 'close');
    try { ws.close(); } catch { ws.terminate(); }
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 500))]);
    if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
  }
}

export function decodeMap(update) {
  const map = [];
  const runs = update.map_diff;
  for (let i = 0; i < runs.length;) {
    const matching = runs[i++];
    for (let j = 0; j < matching; j++) map.push(0);
    if (i === runs.length) break;
    const count = runs[i++];
    for (let end = i + count; i < end; i++) map.push(runs[i]);
  }
  const width = map[0], height = map[1], size = width * height;
  return {
    width, height,
    armies: map.slice(2, 2 + size),
    terrain: map.slice(2 + size, 2 + 2 * size),
    cities: decodeRuns(update.cities_diff),
    generals: update.generals,
    scores: update.scores,
    turn: update.turn,
    attackIndex: update.attackIndex,
    ...Object.fromEntries(['swamps', 'deserts', 'lookouts', 'observatories', 'modifiers']
      .filter(key => update[key] !== undefined).map(key => [key, [...update[key]]])),
  };
}

export function decodeRuns(runs) {
  const values = [];
  for (let i = 0; i < runs.length;) {
    const matching = runs[i++];
    for (let j = 0; j < matching; j++) values.push(0);
    if (i === runs.length) break;
    const count = runs[i++];
    for (let end = i + count; i < end; i++) values.push(runs[i]);
  }
  return values;
}
