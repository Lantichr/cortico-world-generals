import { OfficialEngine, engineSha256 } from './engine-loader.mjs';

export class Referee {
  constructor(spec) {
    this.spec = structuredClone(spec);
    this.width = spec.width; this.height = spec.height;
    this.playerCount = spec.generals.length;
    this.deaths = []; this.events = [];
    const replay = {
      version: 16, mapWidth: spec.width, mapHeight: spec.height,
      generals: [...spec.generals], mountains: spec.mountains ?? [],
      cities: (spec.cities ?? []).map(c => c.index), cityArmies: (spec.cities ?? []).map(c => c.armies),
      observatories: [], lookouts: [], deserts: [], swamps: [], neutrals: [], neutralArmies: [],
      tunnels: [], strongholds: [], lights: [], modifiers: spec.mode === 'city-state' ? [1] : [],
      usernames: spec.generals.map((_, i) => `Player ${i}`), stars: [], playerColors: spec.generals.map((_, i) => i),
      teams: spec.generals.map((_, i) => i), moves: [], afks: [], chats: [], generalTrades: [],
    };
    this.engine = new OfficialEngine(replay);
    this.engine.turn = 1;
    this.engine.onReplaySystemMessage = (text, event) => {
      const entry = { turn: this.turn, ...event };
      this.events.push(entry);
      if (event?.type === 'capture') this.deaths.push(entry);
    };
    this.engine.recalculateScores();
    this.invalid = replay.generals.map(() => 0);
    this.contested = replay.generals.map(() => 0);
    this.moves = replay.generals.map(() => 0);
    this.lastOutcome = [];
  }
  get turn() { return this.engine.turn; }
  get alive() { return this.engine.sockets.map(s => !s.dead); }
  get winner() {
    const alive = this.alive.flatMap((v, i) => v ? [i] : []);
    return alive.length === 1 ? alive[0] : null;
  }
  get censorReason() {
    if (!this.alive.some(Boolean)) return 'no_active_players';
    return this.engine.updatesSinceLastMove >= 1000 ? '1000_ticks_without_effective_moves' : null;
  }
  observe(player) {
    const { engine: e, width: w, height: h } = this;
    const visible = Array(w * h).fill(false);
    for (let i = 0; i < visible.length; i++) {
      if (e.map.tileAt(i) !== player) continue;
      const x = i % w, y = Math.floor(i / w);
      for (let yy = Math.max(0, y - 1); yy <= Math.min(h - 1, y + 1); yy++)
        for (let xx = Math.max(0, x - 1); xx <= Math.min(w - 1, x + 1); xx++) visible[yy * w + xx] = true;
    }
    const terrain = visible.map((v, i) => v ? e.map.tileAt(i) : e.map.tileAt(i) === -2 || e.citySet.has(i) ? -4 : -3);
    return {
      width: w, height: h, playerIndex: player, playerCount: this.playerCount, turn: this.turn,
      armies: visible.map((v, i) => v ? e.map.armyAt(i) : 0), terrain,
      cities: Array.from(e.cities).filter(i => visible[i]),
      generals: Array.from(e.generals, i => i >= 0 && visible[i] ? i : -1),
      scores: Array.from(e.leaderboardScores, s => ({ i: s.i, total: s.total, tiles: s.tiles, dead: !!s.dead })),
      teams: Array.from({ length: this.playerCount }, (_, i) => i),
    };
  }
  validate(player, move) {
    if (move === null) return null;
    if (!move || !Number.isSafeInteger(move.from) || !Number.isSafeInteger(move.to) || typeof move.half !== 'boolean') return 'schema';
    if (move.from < 0 || move.to < 0 || move.from >= this.width * this.height || move.to >= this.width * this.height) return 'bounds';
    if (!this.engine.checkAttackValid(player, move.from, move.to)) return 'illegal_at_snapshot';
    return null;
  }
  step(moves, surrenders = []) {
    if (moves.length !== this.playerCount) throw Error('One action per player required');
    if (this.winner !== null || this.censorReason) throw Error('Game is terminal');
    for (const player of surrenders) {
      if (!Number.isInteger(player) || player < 0 || player >= this.playerCount) throw Error('Invalid surrender seat');
      if (!this.alive[player]) continue;
      this.engine.killPlayer(this.engine.sockets[player]);
      this.events.push({type:'surrender',turn:this.turn,player});
    }
    const outcomes = moves.map((move, player) => {
      if (surrenders.includes(player)) return { kind: 'surrender' };
      if (!this.alive[player]) return { kind: 'dead' };
      const error = this.validate(player, move);
      if (error) { this.invalid[player]++; return { kind: error }; }
      if (move === null) return { kind: 'pass' };
      this.engine.inputBuffer[player].push([move.from, move.to, move.half, this.turn]);
      return { kind: 'submitted' };
    });
    const counts = this.engine.sockets.map(s => s.moveCount);
    this.engine.update();
    outcomes.forEach((outcome, p) => {
      if (outcome.kind !== 'submitted') return;
      if (this.engine.sockets[p].moveCount > counts[p]) { outcome.kind = 'executed'; this.moves[p]++; }
      else { outcome.kind = 'contested'; this.contested[p]++; }
    });
    this.lastOutcome = outcomes;
    return outcomes;
  }
  snapshot() {
    return { turn: this.turn, armies: [...this.engine.map._armies], terrain: [...this.engine.map._map],
      generals: [...this.engine.generals], cities: [...this.engine.cities], alive: this.alive,
      scores: this.engine.leaderboardScores.map(s => ({i:s.i,total:s.total,tiles:s.tiles,dead:!!s.dead})), winner: this.winner };
  }
}
export { engineSha256 };
