import { sameTeam } from '../../../src/teams.ts';
import { ruleProduction } from './rules.mjs';
/** A basic single-column policy with short routes and visible-threat defense. */
export const EASY_OPTIONS = Object.freeze({ moveIntervalTurns: 2, maxRouteSteps: 12, visibleThreatSteps: 4 });

function neighbors(o, i) {
  const w = o.width;
  return [i % w < w - 1 ? i + 1 : -1, i + w < o.terrain.length ? i + w : -1,
    i % w ? i - 1 : -1, i >= w ? i - w : -1].filter(n => n >= 0);
}
const passable = (o, i) => o.terrain[i] >= -1 || o.terrain[i] === -3;
const adjacent = (o, a, b) => Math.abs(a % o.width - b % o.width) + Math.abs(Math.floor(a / o.width) - Math.floor(b / o.width)) === 1;

function routes(o, from, armies, maxSteps, { ownedOnly = false, blocked = -1 } = {}) {
  const queue = [{ tile: from, path: [from], armies }], seen = new Set([from]);
  for (const current of queue) {
    if (current.path.length > maxSteps) continue;
    for (const tile of neighbors(o, current.tile)) {
      if (seen.has(tile) || !passable(o, tile) || o.terrain[tile] !== o.playerIndex && sameTeam(o.teams, o.terrain[tile], o.playerIndex) || tile === blocked || ownedOnly && o.terrain[tile] !== o.playerIndex) continue;
      const depth = current.path.length;
      const defenders = o.armies[tile] + (o.ruleTiles && o.terrain[tile] >= 0
        ? ruleProduction(o.ruleTiles[tile], o.turn, o.turn + depth - 1) : 0);
      let arriving = o.terrain[tile] === o.playerIndex ? current.armies - 1 + defenders : current.armies - 1 - defenders;
      if (arriving <= 0) continue;
      if (o.ruleTiles) arriving += ruleProduction(o.ruleTiles[tile], o.turn + depth - 1, o.turn + depth);
      if (arriving <= 0) continue;
      seen.add(tile); queue.push({ tile, path: [...current.path, tile], armies: arriving });
    }
  }
  return queue;
}

function distances(o, from, maxSteps) {
  const result = new Map([[from, 0]]), queue = [from];
  for (const tile of queue) {
    const distance = result.get(tile);
    if (distance >= maxSteps) continue;
    for (const next of neighbors(o, tile)) if (!result.has(next) && passable(o, next)) {
      result.set(next, distance + 1); queue.push(next);
    }
  }
  return result;
}

export class EasyPolicy {
  constructor() { this.main = null; this.pending = null; this.goal = null; }

  step(o) {
    const p = o.playerIndex, home = o.generals[p], cities = new Set(o.cities);
    const enemyGenerals = new Set(o.generals.filter((tile, player) => player !== p && !sameTeam(o.teams, player, p) && tile >= 0));
    const owned = o.terrain.flatMap((owner, tile) => owner === p && o.armies[tile] > 1 ? [tile] : []);
    owned.sort((a, b) => o.armies[b] - o.armies[a] || a - b);
    if (this.pending && o.turn > this.pending.turn) {
      const old = this.pending;
      if (old.main && o.attackIndex > old.attackIndex && o.terrain[old.to] === p && o.armies[old.from] < old.armies)
        this.main = old.to;
      this.pending = null;
    }
    if (!owned.includes(this.main)) this.main = owned[0] ?? null;
    const homeDistances = home >= 0 ? distances(o, home, EASY_OPTIONS.visibleThreatSteps) : new Map();
    const threats = o.terrain.flatMap((owner, tile) => owner >= 0 && owner !== p && !sameTeam(o.teams, owner, p) && !o.scores.find(s => s.i === owner)?.dead
      && homeDistances.has(tile) && o.armies[tile] > homeDistances.get(tile)
      ? [{ tile, distance: homeDistances.get(tile), arriving: o.armies[tile] - homeDistances.get(tile) }] : []);
    threats.sort((a, b) => a.distance - b.distance || b.arriving - a.arriving || a.tile - b.tile);
    const reserve = (except = -1) => Math.max(1, ...threats.filter(t => t.tile !== except).map(t => t.arriving + 1));
    const moveFor = (from, to, removeThreat = false) => {
      if (!adjacent(o, from, to) || o.terrain[from] !== p || o.armies[from] < 2 || !passable(o, to) || o.terrain[to] !== p && sameTeam(o.teams, o.terrain[to], p)) return null;
      const keep = from === home ? reserve(removeThreat ? to : -1) : 1;
      for (const half of [false, true]) {
        const sent = half ? Math.floor(o.armies[from] / 2) : o.armies[from] - 1;
        if (sent < 1 || o.armies[from] - sent < keep) continue;
        if (o.terrain[to] !== p && sent <= o.armies[to]) continue;
        return { from, to, half };
      }
      return null;
    };
    const result = (move, kind, target, phase) => {
      if (move) this.pending = { ...move, main: move.from === this.main, turn: o.turn,
        attackIndex: o.attackIndex ?? 0, armies: o.armies[move.from] };
      return { move, reason: `easy_${kind}:${phase}`, task: { kind, target }, observedTurn: o.turn,
        execution: { mode: 'basic', phase, mainTile: this.main, allocatedTiles: move ? 1 : 0 } };
    };

    // Removing an adjacent attacker can release its own home reserve immediately.
    for (const threat of threats) if (threat.distance === 1) {
      for (const from of owned) {
        const move = moveFor(from, threat.tile, true);
        if (move) return result(move, enemyGenerals.has(threat.tile) ? 'capture_general' : 'defend', threat.tile, 'intercept');
      }
    }
    if (home >= 0 && o.terrain[home] === p && o.armies[home] < reserve()) {
      const reinforcements = [];
      for (const from of owned) if (from !== home) {
        const route = routes(o, from, o.armies[from], Math.min(EASY_OPTIONS.visibleThreatSteps, threats[0]?.distance ?? 0))
          .find(r => r.tile === home && r.path.length > 1);
        if (route) reinforcements.push(route);
      }
      reinforcements.sort((a, b) => b.armies - a.armies || a.path.length - b.path.length);
      for (const route of reinforcements) {
        const move = moveFor(route.path[0], route.path[1]);
        if (move) return result(move, 'defend', home, 'reinforce');
      }
    }

    if (o.turn % EASY_OPTIONS.moveIntervalTurns !== 0 || this.main === null)
      return result(null, 'wait', home >= 0 ? home : null, 'cadence');
    const blocked = reserve() > 1 && this.main !== home ? home : -1;
    const available = routes(o, this.main, o.armies[this.main], EASY_OPTIONS.maxRouteSteps, { blocked });
    const candidates = available.filter(r => r.path.length > 1 && o.terrain[r.tile] !== p);
    const kindOf = r => enemyGenerals.has(r.tile) ? 'capture_general' : cities.has(r.tile) ? 'capture_city' : 'expand';
    const priority = { capture_general: 3, capture_city: 2, expand: 1 };
    const suitable = candidates.filter(r => kindOf(r) === 'expand' || r.armies >= 2);
    let objective = this.goal && suitable.find(r => r.tile === this.goal.target && kindOf(r) === this.goal.kind);
    const sorted = [...suitable].sort((a, b) => priority[kindOf(b)] - priority[kindOf(a)] || a.path.length - b.path.length || b.armies - a.armies || a.tile - b.tile);
    if (!objective || sorted[0] && priority[kindOf(sorted[0])] > priority[kindOf(objective)]) objective = sorted[0];
    this.goal = objective ? { target: objective.tile, kind: kindOf(objective) } : null;

    // One short owned route replenishes the column; there is no multi-source gather search.
    for (const from of owned) if (from !== this.main && o.armies[from] > o.armies[this.main] * 1.5) {
      const route = routes(o, from, o.armies[from], 6, { ownedOnly: true, blocked: reserve() > 1 && this.main !== home ? home : -1 })
        .find(r => r.tile === this.main);
      if (route && route.path.length > 1) {
        const move = moveFor(from, route.path[1]);
        if (move) return result(move, 'gather', this.main, 'supply');
      }
    }
    if (objective) {
      const move = moveFor(this.main, objective.path[1]);
      if (move) return result(move, kindOf(objective), objective.tile, 'advance');
    }
    // An underfunded home can stay guarded while another stack expands.
    for (const from of owned) if (from !== home && from !== this.main) {
      const route = routes(o, from, o.armies[from], EASY_OPTIONS.maxRouteSteps, { blocked: home })
        .find(r => r.path.length > 1 && o.terrain[r.tile] !== p);
      if (route) {
        const move = moveFor(from, route.path[1]);
        if (move) { this.main = from; this.goal = { kind: kindOf(route), target: route.tile }; return result(move, kindOf(route), route.tile, 'advance'); }
      }
    }
    return result(null, 'wait', home >= 0 ? home : null, 'guard');
  }
}
