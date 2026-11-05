import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AgentDecision, AgentObservation, StrategyIntent } from '../../src/agent/contracts.ts';
import { FfaArena, type FfaMove } from '../../tests/agent/ffa-arena.ts';
import type { Scenario } from './scenarios.ts';
import type { CaseResult } from './runner.ts';

export const PROMPT_PROFILES = ['P0', 'P1', 'P2', 'P3'] as const;
export type PromptProfile = typeof PROMPT_PROFILES[number];
export type MapFamily = 'open' | 'corridor' | 'cities';
export interface TournamentMatch { id: string; seed: number; family: MapFamily; seat: number;
  profile: PromptProfile; opponentBudgetMs: number; opponentNodes: number }
export interface OpponentPolicy { decide(observation: AgentObservation, intent?: StrategyIntent | null): AgentDecision }

export function promptSchedule(): TournamentMatch[] {
  const matches: TournamentMatch[] = [];
  let block = 0;
  for (const [familyIndex, family] of (['open', 'corridor', 'cities'] as const).entries()) {
    for (let index = 0; index < 4; index++) {
      const seed = 71000 + familyIndex * 100 + index;
      for (const seat of [0, 1]) {
        for (let offset = 0; offset < 4; offset++) {
          const profile = PROMPT_PROFILES[(block + offset) % 4];
          matches.push({ id: `${family}-${seed}-s${seat}-${profile}`, seed, family, seat, profile,
            opponentBudgetMs: index < 2 ? 20 : 50, opponentNodes: index < 2 ? 2000 : 4000 });
        }
        block++;
      }
    }
  }
  return matches;
}

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
}

/** Rotationally symmetric terrain keeps both seats on the same seeded board. */
export function tournamentMap(match: Pick<TournamentMatch, 'family' | 'seed'>): FfaArena {
  const width = 15, height = 15, last = width * height - 1;
  const arena = new FfaArena(width, height, [32, 192]);
  const rng = random(match.seed);
  const putMountain = (index: number) => {
    const x = index % width, y = Math.floor(index / width);
    if (Math.abs(x - 2) + Math.abs(y - 2) < 3 || Math.abs(x - 12) + Math.abs(y - 12) < 3) return;
    arena.cells[index].mountain = arena.cells[last-index].mountain = true;
  };
  if (match.family === 'corridor') {
    for (let y = 0; y < height; y++) if (![3, 7, 11].includes(y)) putMountain(y * width + 7);
  }
  for (let index = 0; index < last / 2; index++) {
    // Keep two continuous routes between the spawn neighborhoods.
    const x = index % width, y = Math.floor(index / width);
    if (x === 2 || y === 2 || x === 12 || y === 12 || x === 7) continue;
    if (rng() < (match.family === 'open' ? 0.05 : 0.12)) putMountain(index);
  }
  const cityPairs = match.family === 'cities' ? [36, 51, 64, 80] : [64, 80];
  for (const index of cityPairs) {
    const armies = 25 + Math.floor(rng() * 21);
    for (const position of [index, last-index]) Object.assign(arena.cells[position], { mountain: false, city: true, armies });
  }
  return arena;
}

export function mapHash(match: Pick<TournamentMatch, 'family' | 'seed'>): string {
  const arena = tournamentMap(match);
  return createHash('sha256').update(JSON.stringify({ width: arena.width, height: arena.height,
    cells: arena.cells, generals: arena.generals })).digest('hex');
}

export function tournamentScenario(match: TournamentMatch,
  makeOpponent: () => OpponentPolicy, onDecision?: (value: Record<string, unknown>) => void): Scenario {
  let opponent: OpponentPolicy;
  return { id: match.id, description: 'Seeded standard 1v1.',
    operatorTask: { instruction: '控制 playerIndex 对应的玩家，争取赢得本局。' },
    create() { opponent = makeOpponent(); return { arena: tournamentMap(match), player: match.seat }; },
    scriptedOpponent(arena) {
      const player = 1-match.seat, observation = arena.observe(player);
      const decision = opponent.decide({ ...observation, gameId: match.id });
      const moves: Array<FfaMove | null> = [null, null];
      if (arena.alive[player] && decision.kind === 'move') moves[player] = decision.move;
      onDecision?.({ player, observedTurn: observation.turn, observation, decision });
      return { moves, skipped: [] };
    } };
}

export function readPromptProfiles(files: Record<PromptProfile, string>): Record<PromptProfile, string> {
  const profiles = Object.fromEntries(PROMPT_PROFILES.map(profile => [profile, readFileSync(files[profile], 'utf8')])) as Record<PromptProfile, string>;
  if (profiles.P0 !== '' || PROMPT_PROFILES.slice(1).some(profile => !profiles[profile].trim())) throw new Error('Invalid prompt profile files');
  return profiles;
}

export function summarizeMatches(results: Array<{ match: TournamentMatch; result: CaseResult }>) {
  return PROMPT_PROFILES.map(profile => {
    const rows = results.filter(row => row.match.profile === profile), games = rows.map(row => row.result);
    const sum = (key: 'modelCalls' | 'modelErrors' | 'timeouts' | 'acceptedIntents' | 'rejectedIntents' | 'intentMoves' | 'preemptedMoves' | 'autonomousMoves' | 'inputTokens' | 'outputTokens') => games.reduce((total, row) => total+row[key], 0);
    return { profile, games: games.length, wins: games.filter(row => row.outcome === 'win').length,
      losses: games.filter(row => row.outcome === 'loss').length, unfinished: games.filter(row => row.outcome === 'unfinished').length,
      winRate: games.length ? games.filter(row => row.outcome === 'win').length/games.length : null,
      modelCalls: sum('modelCalls'), modelErrors: sum('modelErrors'), timeouts: sum('timeouts'),
      acceptedIntents: sum('acceptedIntents'), rejectedIntents: sum('rejectedIntents'),
      intentMoves: sum('intentMoves'), preemptedMoves: sum('preemptedMoves'), autonomousMoves: sum('autonomousMoves'),
      inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens') };
  });
}
